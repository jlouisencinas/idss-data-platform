// ─────────────────────────────────────────────────────────────────────────────
// apps-script/idss_listener_realtime.gs
//
// ██████  RETIRED — DO NOT RE-DEPLOY  ██████████████████████████████████████
//
// This project ("IDSS Email Listener", deployed under
// plukfloroespiritu@gmail.com) is no longer in use. The pipeline now relies
// solely on the GitHub Actions cron in .github/workflows/idss-pipeline.yml
// (every 3h, gated by scripts/check_branch_emails.py) — decided 2026-08-20.
//
// Kept in this repo only as a record of what it was and why it was shut
// down. Do not propose reviving it, patching it further, or treating it as
// part of the live trigger path — see CLAUDE.md ("Where things run").
//
// ── WHY IT WAS RETIRED ────────────────────────────────────────────────────
// Originally: a Gmail Pub/Sub push listener meant to dispatch
// idss-pipeline.yml within 2-5 seconds of the 4th branch report email
// arriving — a latency optimization on top of the cron above.
//
// _processMessage() had a broken template literal — `${${branch}` instead
// of `+${branch}` — a hard JavaScript SyntaxError. Apps Script parses the
// WHOLE file before running any function, so every single doPost invocation
// failed instantly (before even reaching its own try/catch — a parse error
// isn't a runtime error the script can trap). Pub/Sub never received an
// HTTP 200 ack, so it kept redelivering every branch-report notification
// per its retry/backoff policy — each redelivery a brand-new, guaranteed-to-
// fail execution. That retry pile-up is what drove the Google account
// toward its 1000-simultaneous-execution ceiling (the alert that surfaced
// this). The bug had been live since ~2026-06-16 with zero data impact,
// since the cron kept running regardless — only the "instant" latency and,
// eventually, execution quota were lost.
// (The one-line fix + hardening that were drafted for it — Pub/Sub
// message-id dedupe, an optional shared-secret token — are still visible
// further down in this file for reference, but were never redeployed once
// the decision was made to retire the listener instead of re-fixing it.)
//
// ── DECOMMISSION CHECKLIST (do these manually — outside this repo) ────────
// None of this can be done from here; these are live Google-side resources.
//   1. Apps Script editor (script.google.com), logged into
//      plukfloroespiritu@gmail.com, open "IDSS Email Listener":
//        • Run  stopGmailWatch()  once — tells Gmail to stop pushing
//          notifications for this mailbox. This is the step that actually
//          stops new executions from being triggered.
//        • Triggers (clock icon, left sidebar) → delete the time-driven
//          `renewGmailWatch` trigger — otherwise it keeps trying to
//          re-arm the watch every 6 days.
//        • Deploy → Manage deployments → Archive the Web App deployment,
//          so the public /exec URL stops accepting requests entirely.
//   2. Google Cloud Console (console.cloud.google.com), same project used
//      for Pub/Sub in the original setup:
//        • Pub/Sub → Subscriptions → delete `idss-gmail-sub`.
//        • Pub/Sub → Topics → delete `idss-gmail-push` (only if nothing
//          else in the project publishes to it).
//   3. Gmail (plukfloroespiritu@gmail.com), optional cleanup:
//        • Settings → Filters — the "BranchReport" label filter is now
//          inert (nothing reads the label) but harmless to leave in place.
// ────────────────────────────────────────────────────────────────────────────

const CONFIG = {
  expectedBranches: 4,
  githubRepo:       'jlouisencinas/idss-data-platform',
  workflowFile:     'idss-pipeline.yml',
  githubBranch:     'main',
  alertEmail:       'jlouisencinas@gmail.com',
  stateTtlDays:     3,
  // Gmail filter (Settings → Filters) must apply this label to branch report
  // emails. Watching only this label (instead of the whole INBOX) keeps Gmail
  // API usage low enough to stay under Apps Script's daily quota.
  watchLabelName:   'BranchReport'
};


// ─── Push entry point ─────────────────────────────────────────────────────────

/**
 * Pub/Sub calls this the moment a new email arrives in Gmail.
 * Must return HTTP 200 quickly — heavy work happens synchronously but fast.
 */
function doPost(e) {
  try {
    const envelope = JSON.parse(e.postData.contents);

    // ── Reject stray/bot traffic fast — before touching Gmail/GitHub at all.
    // Only enforced if PUSH_TOKEN is set in Script Properties (see STEP 5c).
    const expectedToken = PropertiesService.getScriptProperties().getProperty('PUSH_TOKEN');
    if (expectedToken && (e.parameter.token !== expectedToken)) {
      console.log('doPost: rejected — missing/invalid token.');
      return ContentService.createTextOutput('Forbidden').setMimeType(ContentService.MimeType.TEXT);
    }

    // ── Dedupe redelivered Pub/Sub messages before doing any real work.
    // Pub/Sub redelivers a message if it isn't acked within the subscription's
    // ack deadline; redeliveries carry the SAME message.messageId. Without
    // this check, a slow run or a broken deployment turns into a retry storm
    // that burns through the simultaneous-executions quota (this is what
    // happened here — see the 2026-08-20 FIX note above).
    const messageId = envelope.message && envelope.message.messageId;
    if (messageId) {
      const cache = CacheService.getScriptCache();
      const cacheKey = 'seen_' + messageId;
      if (cache.get(cacheKey)) {
        console.log('doPost: duplicate delivery of ' + messageId + ' — skipping.');
        return ContentService.createTextOutput('OK (duplicate)').setMimeType(ContentService.MimeType.TEXT);
      }
      cache.put(cacheKey, '1', 600); // 10 min TTL — comfortably covers Pub/Sub's retry window
    }

    // Pub/Sub wraps payload as base64 inside message.data
    const gmailData = JSON.parse(
      Utilities.newBlob(Utilities.base64Decode(envelope.message.data))
        .getDataAsString()
    );
    // gmailData = { emailAddress: "jlouisencinas@gmail.com", historyId: "12345" }
    _onGmailHistoryUpdate(String(gmailData.historyId));

  } catch (err) {
    console.log('doPost error: ' + err);
  }

  // Always acknowledge — Pub/Sub retries on non-200
  return ContentService.createTextOutput('OK').setMimeType(ContentService.MimeType.TEXT);
}


// ─── Core logic ─────────────────────────────────────────────────────────────

function _onGmailHistoryUpdate(newHistoryId) {
  // Prevent concurrent executions from racing on state + GitHub trigger
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(8000)) {
    console.log('Could not acquire lock — skipping duplicate execution.');
    return;
  }

  try {
    const props  = PropertiesService.getScriptProperties();
    const token  = props.getProperty('GITHUB_TOKEN');
    const lastId = props.getProperty('last_history_id');

    console.log('doPost: newHistoryId=' + newHistoryId + ' lastId=' + lastId);

    if (!lastId) {
      props.setProperty('last_history_id', newHistoryId);
      console.log('No stored cursor yet — initializing to ' + newHistoryId + ' (nothing to process this run).');
      return;
    }

    // Cache the label ID in Script Properties instead of calling Labels.list() on
    // every push — that doubled Gmail API quota usage per notification.
    let labelId = props.getProperty('watch_label_id');
    if (!labelId) {
      labelId = _getLabelId(CONFIG.watchLabelName);
      if (labelId) props.setProperty('watch_label_id', labelId);
    }
    // NOTE: deliberately not filtering History.list by labelId, and deliberately
    // NOT trusting added.message.labelIds either — both reflect label state AT
    // THE MOMENT of the messageAdded event, which can predate the Gmail filter
    // actually attaching our label. Below we fetch each message live and check
    // its CURRENT labels instead, so a slightly-delayed filter can't cause us
    // to miss it.
    let historyPage;
    try {
      historyPage = Gmail.Users.History.list('me', {
        startHistoryId: lastId,
        historyTypes:   ['messageAdded']
      });
    } catch (err) {
      console.log('History.list error: ' + err);
      _advanceHistoryCursor(props, lastId, newHistoryId);
      return;
    }

    // Advance cursor (never backward — out-of-order/backlogged pushes can
    // arrive with an older historyId than what we've already processed)
    _advanceHistoryCursor(props, lastId, newHistoryId);

    const records = (historyPage && historyPage.history) ? historyPage.history : [];
    console.log('History.list returned ' + records.length + ' record(s).');
    if (!records.length) return;

    // Load state: { "20260614": ["ESPERA BRANCH", "POLARIS LIFE INS. AGENCY INC.", ...] }
    const state = JSON.parse(props.getProperty('branch_state') || '{}');
    _pruneStaleState(state);

    const datesToTrigger = new Set();

    for (const record of records) {
      for (const added of (record.messagesAdded || [])) {
        const msg = GmailApp.getMessageById(added.message.id);
        if (!msg) {
          console.log('Could not fetch message ' + added.message.id);
          continue;
        }

        if (labelId) {
          // Live label check (not the history-event snapshot) — the filter
          // that applies our label can run a beat after this messageAdded
          // event was recorded.
          const liveLabels = msg.getThread().getLabels().map(l => l.getName());
          if (!liveLabels.includes(CONFIG.watchLabelName)) {
            console.log('Skipping "' + msg.getSubject() + '" — label not on it yet (live labels: ' + liveLabels.join(', ') + ')');
            continue;
          }
        }

        _processMessage(msg, state, datesToTrigger);
      }
    }

    props.setProperty('branch_state', JSON.stringify(state));

    // Trigger GitHub for each completed date
    for (const date of datesToTrigger) {
      const branches = state[date];
      const ok = _triggerGitHub(token, date, branches);
      if (ok) delete state[date];
    }

    // Final save after successful triggers removed their dates
    props.setProperty('branch_state', JSON.stringify(state));

  } finally {
    lock.releaseLock();
  }
}


/** Only move the stored history cursor forward — out-of-order/backlogged
 *  push deliveries can carry an older historyId than what's already stored. */
function _advanceHistoryCursor(props, lastId, newHistoryId) {
  if (Number(newHistoryId) > Number(lastId)) {
    props.setProperty('last_history_id', newHistoryId);
  }
}


function _processMessage(message, state, datesToTrigger) {
  const subject = message.getSubject();

  // Match: "Branch Production Reports as of 20260614 (ESPERA BRANCH)"
  const match = subject.match(
    /Branch Production Reports as of (\d{8})(?:\s+\((.+?)\))?/i
  );
  if (!match) return;

  const date   = match[1];                       // "20260614"
  const branch = (match[2] || 'unknown').trim(); // "ESPERA BRANCH"

  if (!state[date]) state[date] = [];

  if (!state[date].includes(branch)) {
    state[date].push(branch);
    // FIXED: was `${${branch}` — a broken template literal (hard SyntaxError)
    // that prevented the WHOLE file from parsing, so every doPost() invocation
    // failed instantly and Pub/Sub redelivered forever. See 2026-08-20 FIX note.
    console.log(`[${date}] +${branch}  →  ${state[date].length}/${CONFIG.expectedBranches}`);
  }

  if (state[date].length >= CONFIG.expectedBranches) {
    datesToTrigger.add(date);
  }
}


function _triggerGitHub(token, date, branches) {
  const url =
    `https://api.github.com/repos/${CONFIG.githubRepo}` +
    `/actions/workflows/${CONFIG.workflowFile}/dispatches`;

  try {
    const res = UrlFetchApp.fetch(url, {
      method:             'post',
      contentType:        'application/json',
      headers: {
        'Authorization':        `Bearer ${token}`,
        'Accept':               'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28'
      },
      payload:            JSON.stringify({ ref: CONFIG.githubBranch }),
      muteHttpExceptions: true
    });

    const code = res.getResponseCode();

    if (code === 204) {
      console.log(`✅ GitHub triggered for ${date}  [${branches.join(', ')}]`);
      return true;
    }

    const body = `HTTP ${code}: ${res.getContentText()}`;
    console.log('❌ ' + body);
    GmailApp.sendEmail(
      CONFIG.alertEmail,
      `[IDSS] ⚠️ GitHub trigger failed — ${date}`,
      body
    );
    return false;

  } catch (err) {
    console.log('❌ Exception: ' + err);
    GmailApp.sendEmail(
      CONFIG.alertEmail,
      `[IDSS] ⚠️ GitHub trigger exception — ${date}`,
      String(err)
    );
    return false;
  }
}


function _pruneStaleState(state) {
  const cutoff = new Date();
  cutoff.setDate(cutoff.getDate() - CONFIG.stateTtlDays);
  const cutoffStr = Utilities.formatDate(cutoff, 'Asia/Manila', 'yyyyMMdd');
  for (const date of Object.keys(state)) {
    if (date < cutoffStr) {
      console.log('Pruning stale date: ' + date);
      delete state[date];
    }
  }
}


// ─── Setup & maintenance ──────────────────────────────────────────────────────

/**
 * Run ONCE (after deploying as Web App) to tell Gmail to push notifications
 * to your Pub/Sub topic whenever a new email arrives.
 * Creates a 6-day renewal trigger automatically (Gmail watch expires after 7 days).
 */
function setupGmailWatch() {
  const props      = PropertiesService.getScriptProperties();
  const pubsubTopic = props.getProperty('PUBSUB_TOPIC');

  if (!pubsubTopic) {
    console.log('❌ Set PUBSUB_TOPIC in Script Properties first.');
    console.log('   Format: projects/YOUR_PROJECT_ID/topics/idss-gmail-push');
    return;
  }

  const labelId = _getLabelId(CONFIG.watchLabelName);
  if (!labelId) {
    console.log(`❌ Label "${CONFIG.watchLabelName}" not found. Create a Gmail filter`);
    console.log('   that applies this label to branch report emails, then retry.');
    return;
  }

  const response = Gmail.Users.watch({ labelIds: [labelId], topicName: pubsubTopic }, 'me');

  props.setProperty('last_history_id', String(response.historyId));
  props.setProperty('watch_label_id', labelId);
  console.log('Gmail watch active.');
  console.log('  historyId : ' + response.historyId);
  console.log('  expires   : ' + new Date(Number(response.expiration)));

  // Remove any existing renewal trigger to avoid duplicates
  ScriptApp.getProjectTriggers()
    .filter(t => t.getHandlerFunction() === 'renewGmailWatch')
    .forEach(t => ScriptApp.deleteTrigger(t));

  // Renew every 6 days (Gmail watch expires after 7)
  ScriptApp.newTrigger('renewGmailWatch')
    .timeBased()
    .everyDays(6)
    .create();

  console.log('✅ Setup complete. Renewal trigger created (every 6 days).');
}

/** Called automatically every 6 days to keep the Gmail watch alive. */
function renewGmailWatch() {
  const props      = PropertiesService.getScriptProperties();
  const pubsubTopic = props.getProperty('PUBSUB_TOPIC');
  const labelId    = _getLabelId(CONFIG.watchLabelName);
  const response   = Gmail.Users.watch({ labelIds: [labelId], topicName: pubsubTopic }, 'me');
  props.setProperty('watch_label_id', labelId);
  console.log('Gmail watch renewed. Expires: ' + new Date(Number(response.expiration)));
}

/** Look up a Gmail label's ID by its display name (Gmail API needs the ID, not the name). */
function _getLabelId(labelName) {
  const labels = Gmail.Users.Labels.list('me').labels || [];
  const match  = labels.find(l => l.name === labelName);
  return match ? match.id : null;
}

/** Stop receiving push notifications (disables the listener). */
function stopGmailWatch() {
  Gmail.Users.stop('me');
  console.log('Gmail watch stopped.');
}


// ─── Debug utilities ──────────────────────────────────────────────────────────

/** Show which branches have arrived for each pending date. */
function viewState() {
  const state = JSON.parse(
    PropertiesService.getScriptProperties().getProperty('branch_state') || '{}'
  );
  const dates = Object.keys(state);
  if (!dates.length) { console.log('State is empty — no pending dates.'); return; }
  for (const date of dates) {
    console.log(`${date}: [${state[date].join(', ')}]  (${state[date].length}/${CONFIG.expectedBranches})`);
  }
}

/** Wipe all tracked state (use if something gets stuck). */
function resetState() {
  PropertiesService.getScriptProperties().deleteProperty('branch_state');
  console.log('State cleared.');
}

/** Fire the GitHub workflow manually to verify your token works. */
function testGitHubTrigger() {
  const token = PropertiesService.getScriptProperties().getProperty('GITHUB_TOKEN');
  if (!token) { console.log('Set GITHUB_TOKEN in Script Properties first.'); return; }
  _triggerGitHub(token, 'MANUAL_TEST', ['test branch']);
}

/**
 * Cheap check (1 Gmail API call): does the cached watch_label_id still match
 * the live label ID? If the label was deleted/recreated, the cache goes stale
 * and History.list's labelId filter silently matches nothing.
 */
function checkLabelIdFreshness() {
  const props  = PropertiesService.getScriptProperties();
  const cached = props.getProperty('watch_label_id');
  const live   = _getLabelId(CONFIG.watchLabelName);

  console.log('cached watch_label_id: ' + cached);
  console.log('live resolved labelId: ' + live);
  console.log(cached === live ? '✅ MATCH' : '❌ MISMATCH — cache is stale');
}

/**
 * Simulate a push notification using recent unread emails.
 * Useful for testing doPost() logic without waiting for a real email.
 */
function testWithRecentEmails() {
  const threads = GmailApp.search(
    'subject:"Branch Production Reports as of" newer_than:7d'
  );
  const state = {};
  const toTrigger = new Set();

  for (const thread of threads) {
    for (const message of thread.getMessages()) {
      _processMessage(message, state, toTrigger);
    }
  }

  console.log('Simulated state: ' + JSON.stringify(state));
  console.log('Dates ready to trigger: ' + JSON.stringify([...toTrigger]));
}

/**
 * Diagnostic: shows the resolved label ID, the stored history cursor, and
 * the raw History.list response so we can see exactly why messages are or
 * aren't being picked up.
 */
function debugHistoryCheck() {
  const props  = PropertiesService.getScriptProperties();
  const lastId = props.getProperty('last_history_id');
  const labelId = _getLabelId(CONFIG.watchLabelName);

  console.log('watchLabelName : ' + CONFIG.watchLabelName);
  console.log('resolved labelId: ' + labelId);
  console.log('stored last_history_id: ' + lastId);

  if (!labelId) {
    console.log('❌ Label not found — check the name matches exactly (case-sensitive).');
    const all = Gmail.Users.Labels.list('me').labels || [];
    console.log('All labels: ' + all.map(l => l.name).join(', '));
    return;
  }

  if (!lastId) {
    console.log('❌ No stored history cursor — run setupGmailWatch() first.');
    return;
  }

  try {
    const historyPage = Gmail.Users.History.list('me', {
      startHistoryId: lastId,
      historyTypes:   ['messageAdded'],
      labelId:        labelId
    });
    console.log('History.list raw response: ' + JSON.stringify(historyPage));
  } catch (err) {
    console.log('❌ History.list threw: ' + err);
  }

  // Also check without the label filter, to see if ANYTHING shows up at all
  try {
    const unfiltered = Gmail.Users.History.list('me', {
      startHistoryId: lastId,
      historyTypes:   ['messageAdded']
    });
    console.log('History.list WITHOUT label filter: ' + JSON.stringify(unfiltered));
  } catch (err) {
    console.log('❌ Unfiltered History.list threw: ' + err);
  }

  // Confirm the label is actually on the most recent matching email
  const threads = GmailApp.search('subject:"Branch Production Reports as of" newer_than:1d');
  for (const thread of threads) {
    for (const message of thread.getMessages()) {
      console.log(
        'Email "' + message.getSubject() + '" labels: ' +
        thread.getLabels().map(l => l.getName()).join(', ')
      );
    }
  }
}
