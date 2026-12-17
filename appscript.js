// ============================================================
//  LKL DATABASE AUTOMATION — Google Apps Script
//  Updated: added PENDING_PRISM_UPDATE queue for new agents
//  Updated: delisted (*) agents are QUEUED for PRISM verification
//           (PENDING_TERMINATION_CHECK) instead of being deleted.
//           Deletion happens only after PRISM confirms termination,
//           via scripts/audit_terminated.py + scripts/delete_terminated.py.
//  Updated: added the "replay" phase (?phase=replay) so an OLD report date
//           can be re-processed without emailing branch managers or
//           rolling the non-month-scoped YTD IDSS / NAP IDSS columns
//           backwards. Triggered by `python main.py --report-date`.
// ============================================================

/* Set by doPost() from ?year=; null for manual editor runs. One execution
   per request in Apps Script, so this cannot leak between runs. */
var REQUESTED_DB_YEAR_ = null;

function doPost(e) {
  // ?phase=replay → the replay-safe subset, for re-processing an OLD report
  //                 date (see processReplayPhase below).
  // anything else, including no phase at all → the normal full chain, so
  //                 existing callers and manual POSTs behave exactly as before.
  const phase = (e && e.parameter && e.parameter.phase) || "";

  // ?year=YYYY names the Database tab to write to. The Python pipeline
  // sends it because IT parsed and validated the report date; relying on
  // CLEANED_RAW!O1 here would be wrong, since updateUnitColumnFromDatabase()
  // clears that sheet before repopulating it from the CSV. Manual runs from
  // the editor send nothing and fall back to O1, which is correct for
  // re-running whatever report is already loaded.
  const yearParam = (e && e.parameter && e.parameter.year) || "";
  REQUESTED_DB_YEAR_ = /^\d{4}$/.test(yearParam) ? yearParam : null;
  if (yearParam && !REQUESTED_DB_YEAR_) {
    throw new Error("Ignoring malformed ?year=" + yearParam + " rather than guessing a tab.");
  }

  if (phase === "replay") {
    processReplayPhase();
    return ContentService.createTextOutput("Replay phase complete (no email sent)");
  }

  processAndFreezeProductionData();
  return ContentService.createTextOutput("Database updated successfully");
}

/* =====================================================
   WHICH YEAR'S DATABASE TAB?

   The destination comes from the REPORT's own date in
   CLEANED_RAW!O1 — never from "now". The December 31
   report does not arrive until early January, so a run
   in January 2027 may legitimately belong to Database
   2026. Keying off the clock would file it under the
   wrong year.

   Missing tab = hard stop, never a fallback to another
   year. Create it ahead of time with:
     py scripts/create_year_sheet.py --year <YEAR> --commit
===================================================== */
function getDbYear_(ss) {
  if (REQUESTED_DB_YEAR_) return REQUESTED_DB_YEAR_;
  const rawSheet = ss.getSheetByName("CLEANED_RAW");
  if (!rawSheet) return null;
  const rawDate = rawSheet.getRange("O1").getValue();
  if (!(rawDate instanceof Date)) return null;
  return Utilities.formatDate(rawDate, ss.getSpreadsheetTimeZone(), "yyyy");
}

function getDbSheetName_(ss) {
  const year = getDbYear_(ss);
  return year ? "Database " + year : null;
}

/* The year's Database tab, or null with a clear reason logged. Callers keep
   their existing "required sheets missing — skipping" guards; the chain-level
   check in assertDbSheet_() is what stops a run outright. */
function getDbSheet_(ss) {
  const name = getDbSheetName_(ss);
  if (!name) {
    Logger.log("getDbSheet_: CLEANED_RAW!O1 holds no report date — cannot tell " +
               "which year's Database tab to use.");
    return null;
  }
  const sheet = ss.getSheetByName(name);
  if (!sheet) {
    Logger.log("getDbSheet_: '" + name + "' does not exist. Create it with " +
               "scripts/create_year_sheet.py --year " + name.replace(/\D/g, "") +
               " --commit before processing a report from that year.");
    return null;
  }
  return sheet;
}

/* Fail the whole chain rather than let individual steps skip themselves and
   leave the month half-written — or, worse, email branch managers off a
   partially updated sheet. */
function assertDbSheet_() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const name = getDbSheetName_(ss);
  if (!name || !ss.getSheetByName(name)) {
    throw new Error(
      "Cannot resolve the Database tab for this report (" + (name || "no date in CLEANED_RAW!O1") +
      "). Nothing has been written. Create the tab with " +
      "scripts/create_year_sheet.py --year <YEAR> --commit, then re-run."
    );
  }
  Logger.log("Target database tab: " + name);
}

function processAndFreezeProductionData() {
  Logger.log("Starting full process...");
  assertDbSheet_();
  updateUnitColumnFromDatabase();
  queueDelistedAgents();           // queue agents marked "*" for PRISM verification (NON-destructive)
  appendUnknownAgentsToDatabase();
  freezeCurrentMonthValues();
  freezeMonthlyRecCount();
  buildBranchApeReconciliation();  // reconcile Database <MONTH> APE vs CLEANED_RAW MTD APE per branch
  sendBranchSummaryEmail();
  Logger.log("All steps completed.");
}

/* =====================================================
   REPLAY PHASE — re-process an OLD report date safely.

   Triggered by the Python pipeline's replay run:
     python main.py --report-date 20261130
   which POSTs ?phase=replay (integrations/apps_script.py).

   Runs ONLY the steps whose writes are scoped to the
   replayed report's OWN month, so replaying e.g. the
   Nov 30 report cannot corrupt the current month:

     ✓ updateUnitColumnFromDatabase  — refresh CLEANED_RAW's UNIT column
     ✓ freezeCurrentMonthValues({includeYtdNap:false})
                                     — writes <MON> CC / <MON> APE only
     ✓ freezeMonthlyRecCount         — <MON> REC, month-windowed
     ✓ buildBranchApeReconciliation  — rebuilt from scratch every run anyway

   Deliberately SKIPPED, and why:

     ✗ queueDelistedAgents — a "*" from months ago is not current evidence
         of delisting; queueing off it would feed stale candidates into
         PENDING_TERMINATION_CHECK for someone to verify against PRISM.
     ✗ appendUnknownAgentsToDatabase — agents who were new as of the old
         report have since been onboarded. Re-appending would duplicate
         them, or re-flag them BRANCH = FOR_DB_UPDATE and send already-
         enriched agents back through PRISM.
     ✗ YTD IDSS / NAP IDSS — single columns, NOT month-scoped. Writing them
         from an old report rolls every agent's year-to-date backwards.
     ✗ sendBranchSummaryEmail — never email branch managers a months-old
         summary. This is the main reason a replay needs its own phase.

   Still overwritten by a replay (unavoidable — they are single-state
   sheets): CLEANED_RAW and OFFICIAL_BRANCH_MTD, which BRANCH_APE_RECON and
   the dashboard read from. Re-run the current report afterwards, or let the
   next scheduled run restore them.
===================================================== */
function processReplayPhase() {
  Logger.log("Starting REPLAY phase (re-processing an old report)...");
  assertDbSheet_();
  updateUnitColumnFromDatabase();
  freezeCurrentMonthValues({ includeYtdNap: false });
  freezeMonthlyRecCount();
  buildBranchApeReconciliation();
  Logger.log("REPLAY phase complete — no email sent, YTD IDSS / NAP IDSS untouched.");
}

/* =====================================================
   STEP 1: Load latest CSV and update UNIT column
===================================================== */
function updateUnitColumnFromDatabase() {
  Logger.log("Starting updateUnitColumnFromDatabase");

  const FOLDER_ID = '1O00CGI9zSzsbGK4S_n3bTAehJ-TUcvrX';
  const RAW_SHEET_NAME = 'CLEANED_RAW';
  // DB_SHEET_NAME removed — the tab is resolved per report year by getDbSheet_().

  const ss = SpreadsheetApp.getActiveSpreadsheet();

  const rawSheet =
    ss.getSheetByName(RAW_SHEET_NAME) || ss.insertSheet(RAW_SHEET_NAME);
  // Resolve the tab BEFORE clearing CLEANED_RAW. With no ?year= — a manual run
  // from the editor, or a pipeline older than that parameter — getDbYear_ falls
  // back to CLEANED_RAW!O1, and clearing first wipes the only copy of the report
  // date, so every such run would die right here. Order matters; do not move
  // this back below the clear.
  const dbSheet = getDbSheet_(ss);
  if (!dbSheet) {
    throw new Error("Database tab for this report not found — see the log above.");
  }

  rawSheet.clearContents();

  /* ---- Build AGENT CODE → UNIT map ---- */
  const dbData = dbSheet.getDataRange().getValues();
  const headers = dbData[0];

  const codeIdx = headers.indexOf("AGENT CODE");
  const unitIdx = headers.indexOf("UM NAME");

  if (codeIdx === -1 || unitIdx === -1) {
    throw new Error("Required columns missing in " + dbSheet.getName());
  }

  const unitMap = {};
  for (let i = 1; i < dbData.length; i++) {
    const code = String(dbData[i][codeIdx]).trim().replace(/\s+/g, '');
    const unit = String(dbData[i][unitIdx]).trim();
    if (code) unitMap[code] = unit;
  }

  Logger.log(`Loaded ${Object.keys(unitMap).length} unit mappings`);

  /* ---- Get latest CSV ---- */
  const folder = DriveApp.getFolderById(FOLDER_ID);
  const files = folder.getFilesByType(MimeType.CSV);

  let latestFile = null;
  let latestTime = 0;

  while (files.hasNext()) {
    const file = files.next();
    const created = file.getDateCreated().getTime();
    if (created > latestTime) {
      latestTime = created;
      latestFile = file;
    }
  }

  if (!latestFile) {
    Logger.log("No CSV file found.");
    return;
  }

  Logger.log(`Processing file: ${latestFile.getName()}`);

  /* ---- Parse CSV and update UNIT ---- */
  const csv = Utilities.parseCsv(
    latestFile.getBlob().getDataAsString("utf-8")
  );

  const output = [csv[0]];

  for (let i = 1; i < csv.length; i++) {
    const row = csv[i];
    const agentCode = String(row[1]).trim().replace(/\s+/g, '');

    if (row[0] === "UNKNOWN" && unitMap[agentCode]) {
      row[0] = unitMap[agentCode];
    }
    output.push(row);
  }

  /* ---- Sort by AGENT CODE ---- */
  const header = output.shift();
  output.sort((a, b) => Number(a[1]) - Number(b[1]));
  output.unshift(header);

  rawSheet
    .getRange(1, 1, output.length, output[0].length)
    .setValues(output);

  Logger.log(`CLEANED_RAW updated with ${output.length - 1} records`);
}

/* =====================================================
   STEP 1b: QUEUE delisted (*) agents for PRISM verification.

   Agents whose name ends with "*" in the IDSS report are
   *delisted candidates* — but the "*" alone is NOT proof of
   termination (active, producing agents can be starred). So
   this step NEVER deletes. It only collects the starred agents
   from CLEANED_RAW (col B = AGENT CODE, col C = AGENT NAME) and
   appends them to the PENDING_TERMINATION_CHECK queue.

   The actual verification + deletion happen out-of-band, where
   PRISM (OTP-gated) can be driven:
     1. scripts/audit_terminated.py --queue
          → looks up each queued agent in PRISM, records STATUS
            in TERMINATED_AUDIT (TERMINATED=TRUE only when PRISM
            status is TERMINATED/RESIGNED/CANCELLED), marks the
            queue row CHECKED.
     2. scripts/delete_terminated.py --commit
          → deletes from the year's Database tab ONLY the rows PRISM
            confirmed as TERMINATED. Dry-run by default.

   Queue columns: A=AGENT CODE, B=AGENT NAME, C=STATUS, D=DETECTED_AT
   Entries are deduped by AGENT CODE so re-runs don't pile up.
===================================================== */
function queueDelistedAgents() {
  Logger.log("Queuing delisted (*) agents for PRISM verification...");

  const QUEUE_NAME = "PENDING_TERMINATION_CHECK";

  const ss       = SpreadsheetApp.getActiveSpreadsheet();
  const rawSheet = ss.getSheetByName("CLEANED_RAW");

  if (!rawSheet) {
    Logger.log("queueDelistedAgents: CLEANED_RAW missing — skipping.");
    return;
  }

  // ── 1. Collect starred (delisted-candidate) agents from CLEANED_RAW ─────────
  // CLEANED_RAW columns: A=UNIT(0), B=AGENT CODE(1), C=AGENT NAME(2)
  const rawData   = rawSheet.getDataRange().getValues();
  const stripStar = function (s) {
    return String(s).trim().replace(/\s*\*+\s*$/, "").trim();
  };

  const delisted = [];   // [{code, name}]
  const seen     = {};   // code -> true (dedupe within this report)

  for (var i = 1; i < rawData.length; i++) {
    var nameCell = String(rawData[i][2]).trim();
    if (!nameCell || !/\*\s*$/.test(nameCell)) continue;   // only names ending with *
    var code = String(rawData[i][1]).trim();
    if (!code || seen[code]) continue;                     // need a code to verify in PRISM
    seen[code] = true;
    delisted.push({ code: code, name: stripStar(nameCell) });
  }

  if (delisted.length === 0) {
    Logger.log("queueDelistedAgents: no delisted (*) agents in this report.");
    return;
  }

  // ── 2. Ensure the queue sheet + header ─────────────────────────────────────
  var queueSheet = ss.getSheetByName(QUEUE_NAME);
  if (!queueSheet) queueSheet = ss.insertSheet(QUEUE_NAME);
  if (queueSheet.getLastRow() === 0) {
    queueSheet.getRange(1, 1, 1, 4)
      .setValues([["AGENT CODE", "AGENT NAME", "STATUS", "DETECTED_AT"]])
      .setBackground("#c9000a").setFontColor("#ffffff").setFontWeight("bold");
  }

  // ── 3. Dedupe against codes already in the queue ───────────────────────────
  const existing = {};
  const qData    = queueSheet.getDataRange().getValues();
  for (var q = 1; q < qData.length; q++) {
    var qc = String(qData[q][0]).trim();
    if (qc) existing[qc] = true;
  }

  const now = Utilities.formatDate(new Date(), ss.getSpreadsheetTimeZone(), "yyyy-MM-dd HH:mm:ss");
  const toAppend = delisted
    .filter(function (a) { return !existing[a.code]; })
    .map(function (a) { return [a.code, a.name, "PENDING", now]; });

  if (toAppend.length === 0) {
    Logger.log("queueDelistedAgents: all " + delisted.length +
      " starred agent(s) already queued — nothing new. NO rows deleted.");
    return;
  }

  queueSheet.getRange(queueSheet.getLastRow() + 1, 1, toAppend.length, 4).setValues(toAppend);

  Logger.log("queueDelistedAgents: queued " + toAppend.length + " new delisted candidate(s) in " +
    QUEUE_NAME + " (" + delisted.length + " starred this report). " +
    "Run scripts/audit_terminated.py --queue to verify in PRISM. NO rows deleted.");
}

/* =====================================================
   STEP 2: Append new (UNKNOWN) agents to Database
   + queue them in PENDING_PRISM_UPDATE
===================================================== */
function appendUnknownAgentsToDatabase() {
  Logger.log("Appending UNKNOWN agents + updating UNIT column as FOR_DB_UPDATE...");

  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const rawSheet = ss.getSheetByName("CLEANED_RAW");
  const dbSheet = getDbSheet_(ss);

  if (!rawSheet || !dbSheet) throw new Error("Sheets missing");

  const rawData = rawSheet.getDataRange().getValues();
  const dbData = dbSheet.getDataRange().getValues();
  const dbHeaders = dbData[0];

  const agentCodeCol = dbHeaders.indexOf("AGENT CODE");
  const agentNameCol = dbHeaders.indexOf("AGENT NAME");
  const unitColInDB = dbHeaders.indexOf("BRANCH");

  if (agentCodeCol === -1 || agentNameCol === -1 || unitColInDB === -1) {
    throw new Error("Required columns not found in Database sheet");
  }

  const existingCodes = new Set(
    dbData.slice(1).map(r => String(r[agentCodeCol]).trim())
  );

  const rowsToInsert = [];
  const rowsToMark = [];

  // --- STEP 1: Scan bottom-to-top for UNKNOWN agents ---
  // Rules:
  //   - "UNKNOWN"        → new agent: collect if not already in DB
  //   - "FOR_DB_UPDATE"  → already queued from a prior run: transparent, never
  //                        a block boundary (always continue, never break)
  //   - anything else    → regular branch row: skip while below UNKNOWN block;
  //                        once we have passed UNKNOWN rows, stop (break)
  const lastRowIndex = rawData.length - 1;
  let passedUnknown = false;

  for (let i = lastRowIndex; i > 0; i--) {
    const row = rawData[i];
    const unit = String(row[0]).trim();
    const code = String(row[1]).trim();
    const name = String(row[2]).trim();

    if (unit === "FOR_DB_UPDATE") {
      continue;   // already-queued agent — scan past it, never treat as a boundary
    }

    if (unit !== "UNKNOWN") {
      if (passedUnknown) break;   // exited the UNKNOWN block going upward
      continue;                   // still in trailing regular rows — keep scanning
    }

    // unit === "UNKNOWN"
    passedUnknown = true;
    if (code && !existingCodes.has(code) && !/\*\s*$/.test(name)) {
      // skip delisted agents (name ends with *) even on first appearance
      const newRow = new Array(dbHeaders.length).fill("");
      newRow[agentCodeCol] = code;
      newRow[agentNameCol] = name;
      newRow[unitColInDB] = "FOR_DB_UPDATE";

      rowsToInsert.push(newRow);
      existingCodes.add(code);
      rowsToMark.push(i + 1);
    }
  }

  Logger.log(passedUnknown
    ? `Scanned bottom-to-top: found UNKNOWN agent(s), ${rowsToInsert.length} new to insert.`
    : "Scanned bottom-to-top: no UNKNOWN rows found — checking for pending FOR_DB_UPDATE agents."
  );

  // --- STEP 3: Insert into Database ---
  if (rowsToInsert.length > 0) {
    function getLastFilledRow(sheet, col) {
      const values = sheet.getRange(2, col + 1, sheet.getMaxRows() - 1).getValues();
      for (let i = values.length - 1; i >= 0; i--) {
        if (String(values[i][0]).trim() !== "") return i + 2;
      }
      return 1;
    }

    const startRow = getLastFilledRow(dbSheet, agentCodeCol) + 1;

    dbSheet
      .getRange(startRow, 1, rowsToInsert.length, rowsToInsert[0].length)
      .setValues(rowsToInsert);

    Logger.log(`Inserted ${rowsToInsert.length} UNKNOWN agents with BRANCH="FOR_DB_UPDATE"`);

    // --- STEP 3b: Queue new agents in PENDING_PRISM_UPDATE ---
    // This sheet is read by the Claude in Chrome workflow to know
    // which agents still need their details fetched from Prism.
    let pendingSheet = ss.getSheetByName("PENDING_PRISM_UPDATE");
    if (!pendingSheet) {
      pendingSheet = ss.insertSheet("PENDING_PRISM_UPDATE");
    }
    pendingSheet.clearContents();

    // Header row
    pendingSheet.getRange(1, 1, 1, 3).setValues([
      ["AGENT CODE", "AGENT NAME", "STATUS"]
    ]);

    // Pending agent rows — STATUS starts as "PENDING"
    const pendingRows = rowsToInsert.map(r => [
      r[agentCodeCol],
      r[agentNameCol],
      "PENDING"
    ]);
    pendingSheet.getRange(2, 1, pendingRows.length, 3).setValues(pendingRows);

    // Style the header for visibility
    pendingSheet.getRange(1, 1, 1, 3)
      .setBackground("#c9000a")
      .setFontColor("#ffffff")
      .setFontWeight("bold");

    Logger.log(`Queued ${pendingRows.length} agents in PENDING_PRISM_UPDATE`);

  } else {
    Logger.log("No new UNKNOWN agents to insert.");

    // Even with no new agents, we may need to REBUILD the pending queue.
    // Scenario: a previous run added agents with BRANCH="FOR_DB_UPDATE" but
    // PENDING_PRISM_UPDATE was cleared before PRISM automation finished.
    const pendingSheet = ss.getSheetByName("PENDING_PRISM_UPDATE");

    // Check whether any PENDING rows already exist in the queue
    let hasPending = false;
    if (pendingSheet) {
      const pendingData = pendingSheet.getDataRange().getValues();
      hasPending = pendingData.slice(1).some(r => String(r[2]).trim() === "PENDING");
    }

    if (hasPending) {
      // PRISM automation is still running — leave the sheet alone
      Logger.log("PENDING_PRISM_UPDATE has unprocessed agents — skipping clear.");
    } else {
      // No active pending rows — check Database for agents still tagged FOR_DB_UPDATE.
      // Exclude any agent whose name in CLEANED_RAW ends with * (delisted).
      const delistedInRaw = new Set(
        rawData.slice(1)
          .filter(r => /\*\s*$/.test(String(r[2]).trim()))
          .map(r => String(r[1]).trim())
          .filter(Boolean)
      );
      const forUpdateAgents = dbData.slice(1).filter(r => {
        const branch = String(r[unitColInDB]).trim();
        const code   = String(r[agentCodeCol]).trim();
        return branch === "FOR_DB_UPDATE" && !delistedInRaw.has(code);
      });

      if (forUpdateAgents.length > 0) {
        // Rebuild PENDING_PRISM_UPDATE so PRISM automation can pick them up
        const sheet = pendingSheet || ss.insertSheet("PENDING_PRISM_UPDATE");
        sheet.clearContents();

        sheet.getRange(1, 1, 1, 3).setValues([["AGENT CODE", "AGENT NAME", "STATUS"]]);

        const pendingRows = forUpdateAgents.map(r => [
          r[agentCodeCol],
          r[agentNameCol],
          "PENDING"
        ]);
        sheet.getRange(2, 1, pendingRows.length, 3).setValues(pendingRows);

        sheet.getRange(1, 1, 1, 3)
          .setBackground("#c9000a")
          .setFontColor("#ffffff")
          .setFontWeight("bold");

        Logger.log(`Rebuilt PENDING_PRISM_UPDATE with ${pendingRows.length} FOR_DB_UPDATE agent(s).`);
      } else {
        // No FOR_DB_UPDATE agents and no pending rows — safe to clear any stale sheet
        if (pendingSheet) {
          pendingSheet.clearContents();
          Logger.log("Cleared completed PENDING_PRISM_UPDATE sheet (all done, nothing pending).");
        }
      }
    }
  }

  // --- STEP 4: Batch update CLEANED_RAW ---
  if (rowsToMark.length > 0) {
    const lastRow = rawSheet.getLastRow();
    for (let i = 0; i < rowsToMark.length; i++) {
      const rowNum = rowsToMark[i];
      if (rowNum <= lastRow) {
        rawSheet.getRange(rowNum, 1).setValue("FOR_DB_UPDATE");
      }
    }
    Logger.log(`Updated ${rowsToMark.length} rows to FOR_DB_UPDATE in CLEANED_RAW`);
  } else {
    Logger.log("No rows to mark in CLEANED_RAW.");
  }
}

/* =====================================================
   STEP 3: Freeze current month values into Database
===================================================== */
function freezeCurrentMonthValues(opts) {
  Logger.log("Starting freezeCurrentMonthValues");

  // includeYtdNap=false is used by the replay phase. YTD IDSS and NAP IDSS are
  // single, non-month-scoped columns, so writing them from an old report would
  // roll every agent's year-to-date figures backwards. <MON> CC / <MON> APE are
  // safe either way — they only ever touch the replayed report's own month.
  // Defaults to true, so every existing caller is unchanged.
  const includeYtdNap = !(opts && opts.includeYtdNap === false);

  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const dbSheet = getDbSheet_(ss);
  const rawSheet = ss.getSheetByName("CLEANED_RAW");

  if (!dbSheet || !rawSheet) {
    throw new Error("Required sheets missing.");
  }

  /* ---- Detect month ---- */
  const rawDate = rawSheet.getRange("O1").getValue();
  const month =
    Utilities.formatDate(rawDate, ss.getSpreadsheetTimeZone(), "MMM")
      .toUpperCase();

  Logger.log(`Detected report month: ${month}`);

  /* ---- Column lookup ---- */
  const headers = dbSheet.getRange(1, 1, 1, dbSheet.getLastColumn()).getValues()[0];

  const colIndex = header =>
    headers.indexOf(header) + 1;

  const ccCol  = colIndex(`${month} CC`);
  const apeCol = colIndex(`${month} APE`);
  const ytdCol = colIndex("YTD IDSS");
  const napCol = colIndex("NAP IDSS");

  const requiredCols = includeYtdNap
    ? [ccCol, apeCol, ytdCol, napCol]
    : [ccCol, apeCol];

  if (requiredCols.some(c => c === 0)) {
    // NOT getUi().alert(): this function runs from doPost() in a web app,
    // where there is no UI context and getUi() itself throws — masking the
    // real "missing column" cause with an unrelated error. Log and bail.
    Logger.log(
      "freezeCurrentMonthValues: missing Database column(s) — " +
      month + " CC=" + ccCol + ", " + month + " APE=" + apeCol +
      ", YTD IDSS=" + ytdCol + ", NAP IDSS=" + napCol + " — skipping."
    );
    return;
  }

  /* ---- Build RAW lookup map ---- */
  const rawData = rawSheet.getDataRange().getValues();
  const rawMap = {};

  for (let i = 1; i < rawData.length; i++) {
    rawMap[rawData[i][1]] = rawData[i];
  }

  /* ---- Prepare values ---- */
  const agentCodes = dbSheet
    .getRange("G2:G")
    .getValues()
    .flat()
    .filter(Boolean);

  const cc  = [];
  const ape = [];
  const ytd = [];
  const nap = [];

  agentCodes.forEach(code => {
    const r = rawMap[code];
    cc.push([r  ? r[5] : 0]);
    ape.push([r ? r[6] : 0]);
    ytd.push([r ? r[7] : 0]);
    nap.push([r ? r[9] : 0]);
  });

  const startRow = 2;
  const count = agentCodes.length;

  dbSheet.getRange(startRow, ccCol,  count, 1).setValues(cc);
  dbSheet.getRange(startRow, apeCol, count, 1).setValues(ape);

  if (includeYtdNap) {
    dbSheet.getRange(startRow, ytdCol, count, 1).setValues(ytd);
    dbSheet.getRange(startRow, napCol, count, 1).setValues(nap);
  }

  Logger.log(
    `Frozen ${month} CC/APE for ${count} agents` +
    (includeYtdNap ? ", plus YTD IDSS / NAP IDSS" : " (YTD IDSS / NAP IDSS skipped — replay)")
  );
}

/* =====================================================
   STEP 3b: Compute and freeze <Month> REC per agent.
   Replicates the sheet formula:
     =IFERROR(COUNTIFS(E:E, G:G, J:J,">="&monthStart, J:J,"<="&monthEnd), 0)
   For each agent (col G = AGENT CODE), counts how many
   other agents list them as recruiter (col E = RECRUITER
   CODE) AND have a DATE APPOINTED (col J) within the
   current report month. Writes results to "<Month> REC".
   No more LOV sheet or hand-maintained formulas needed.
===================================================== */
function freezeMonthlyRecCount() {
  Logger.log("Starting freezeMonthlyRecCount");

  const ss       = SpreadsheetApp.getActiveSpreadsheet();
  const dbSheet  = getDbSheet_(ss);
  const rawSheet = ss.getSheetByName("CLEANED_RAW");

  if (!dbSheet || !rawSheet) {
    Logger.log("freezeMonthlyRecCount: required sheets missing — skipping.");
    return;
  }

  // ── Derive month + full month window from the IDSS report date ───────────────
  // CLEANED_RAW!O1 holds the IDSS report date (e.g. May 16, 2026).
  // Window = 1st → last day of that month, regardless of which day it is.
  // No LOV sheet dependency — the window is always the complete calendar month.
  const rawDate = rawSheet.getRange("O1").getValue();
  if (!(rawDate instanceof Date)) {
    Logger.log("freezeMonthlyRecCount: CLEANED_RAW!O1 is not a date — skipping.");
    return;
  }
  const tz         = ss.getSpreadsheetTimeZone();
  const month      = Utilities.formatDate(rawDate, tz, "MMM").toUpperCase();        // "MAY"
  const year       = parseInt(Utilities.formatDate(rawDate, tz, "yyyy"), 10);       // 2026
  const monthNum   = parseInt(Utilities.formatDate(rawDate, tz, "M"),    10);       // 5 (1-based)
  const lastDay    = new Date(year, monthNum, 0).getDate();                         // last day of month
  const monthStartStr = year + String(monthNum).padStart(2, "0") + "01";           // "20260501"
  const monthEndStr   = year + String(monthNum).padStart(2, "0") +
                        String(lastDay).padStart(2, "0");                           // "20260531"
  Logger.log("freezeMonthlyRecCount: IDSS date " +
    Utilities.formatDate(rawDate, tz, "MMM d, yyyy") +
    " → window " + monthStartStr + " – " + monthEndStr);

  // ── Locate required columns by header name (resilient to reordering) ────────
  const data    = dbSheet.getDataRange().getValues();
  const headers = data[0];

  // RECRUITER NAME    — the recruiter's first name stored on each agent's row
  // FIRST NAME BASIS  — this agent's own first name (dedicated column)
  // DATE APPOINTED    — used to filter agents appointed within the month window
  // Matching: RECRUITER NAME value == FIRST NAME BASIS value → same person
  const recruiterNameCol = headers.indexOf("RECRUITER NAME");   // col F
  const firstNameCol     = headers.indexOf("FIRST NAME BASIS"); // dedicated column
  const aptDateCol       = headers.indexOf("DATE APPOINTED");   // col J
  const recCol           = headers.indexOf(month + " REC");     // e.g. "MAY REC"

  if (recruiterNameCol === -1 || firstNameCol === -1 || aptDateCol === -1) {
    Logger.log("freezeMonthlyRecCount: missing column(s) — " +
      "RECRUITER NAME=" + recruiterNameCol +
      ", FIRST NAME BASIS=" + firstNameCol +
      ", DATE APPOINTED=" + aptDateCol + " — skipping.");
    return;
  }
  if (recCol === -1) {
    Logger.log('freezeMonthlyRecCount: "' + month + ' REC" column not found — skipping.');
    return;
  }

  // ── Helper: convert a date value to YYYYMMDD string in spreadsheet timezone ─
  const toDateStr = function(v) {
    var d = (v instanceof Date && !isNaN(v.getTime())) ? v
          : (typeof v === "string" && v.trim() ? new Date(v) : null);
    if (!d || isNaN(d.getTime())) return null;
    return Utilities.formatDate(d, tz, "yyyyMMdd");
  };

  // ── Pass 1: count recruits per recruiter ─────────────────────────────────────
  // For every agent whose DATE APPOINTED falls in the month window,
  // increment the count keyed by their RECRUITER NAME value.
  const recCounts = {}; // recruiterName (uppercased) → recruit count
  for (var i = 1; i < data.length; i++) {
    var recruiterName = String(data[i][recruiterNameCol]).trim().toUpperCase();
    if (!recruiterName) continue;

    var apptStr = toDateStr(data[i][aptDateCol]);
    if (!apptStr) continue;

    if (apptStr >= monthStartStr && apptStr <= monthEndStr) {
      recCounts[recruiterName] = (recCounts[recruiterName] || 0) + 1;
    }
  }

  // ── Pass 2: write count to the matching recruiter row ────────────────────────
  // Each agent has a FIRST NAME BASIS value. If that value matches a key in
  // recCounts (i.e. their first name appears as a RECRUITER NAME for agents
  // appointed this month), write the count to their <Month> REC cell.
  var recValues = [];
  for (var j = 1; j < data.length; j++) {
    var firstName = String(data[j][firstNameCol]).trim().toUpperCase();
    recValues.push([recCounts[firstName] || 0]);
  }

  var count = data.length - 1;
  dbSheet.getRange(2, recCol + 1, count, 1).setValues(recValues);
  SpreadsheetApp.flush(); // commit before sendBranchSummaryEmail reads the sheet

  var sample = Object.keys(recCounts).slice(0, 5).map(function(k) {
    return k + "=" + recCounts[k];
  }).join(", ");
  Logger.log("freezeMonthlyRecCount: wrote " + month + " REC for " + count +
    " agents. " + Object.keys(recCounts).length + " recruiter(s) found." +
    (sample ? " Sample: " + sample : " — check RECRUITER NAME values vs AGENT NAME words."));
}

/* =====================================================
   STEP 3c: BRANCH APE reconciliation (Database vs CLEANED_RAW).

   Builds/refreshes a "BRANCH_APE_RECON" sheet comparing, per BRANCH:
     • DB <MONTH> APE  = sum of the frozen "<MONTH> APE" column in Database <year>
     • RAW MTD APE     = sum of "MTD APE" in CLEANED_RAW for the same agents
     • DIFF            = DB − RAW  (0 means the freeze matches the raw report)

   CLEANED_RAW has no BRANCH column, so each raw row is attributed to a branch
   via its AGENT CODE → BRANCH mapping from Database <year>. Raw agents with no
   matching Database row are bucketed as "(unmatched)" so the column totals
   still tie out and explain any gap. Rows are sorted by |DIFF| so mismatches
   surface at the top; non-zero diffs are highlighted.

   Month is detected from CLEANED_RAW!O1 (same source the freeze steps use).
   Read-only against source data — only writes the recon sheet.
===================================================== */
function buildBranchApeReconciliation() {
  Logger.log("Starting buildBranchApeReconciliation");

  const RECON_SHEET = "BRANCH_APE_RECON";

  const ss       = SpreadsheetApp.getActiveSpreadsheet();
  const dbSheet  = getDbSheet_(ss);
  const rawSheet = ss.getSheetByName("CLEANED_RAW");

  if (!dbSheet || !rawSheet) {
    Logger.log("buildBranchApeReconciliation: required sheets missing — skipping.");
    return;
  }

  // ── Detect month (same source as the freeze steps) ──────────────────────────
  const rawDate = rawSheet.getRange("O1").getValue();
  if (!(rawDate instanceof Date)) {
    Logger.log("buildBranchApeReconciliation: CLEANED_RAW!O1 is not a date — skipping.");
    return;
  }
  const tz    = ss.getSpreadsheetTimeZone();
  const month = Utilities.formatDate(rawDate, tz, "MMM").toUpperCase();   // e.g. "JUN"

  const num = function (v) {
    const n = parseFloat(String(v).replace(/,/g, ""));
    return isNaN(n) ? 0 : n;
  };

  // ── Database side: locate columns, build code→branch map + DB totals ────────
  const dbData    = dbSheet.getDataRange().getValues();
  const dbHeaders = dbData[0];
  const branchCol = dbHeaders.indexOf("BRANCH");
  const dbCodeCol = dbHeaders.indexOf("AGENT CODE");
  const dbApeCol  = dbHeaders.indexOf(month + " APE");

  if (branchCol === -1 || dbCodeCol === -1 || dbApeCol === -1) {
    Logger.log("buildBranchApeReconciliation: missing Database column(s) — " +
      "BRANCH=" + branchCol + ", AGENT CODE=" + dbCodeCol + ", " + month + " APE=" + dbApeCol +
      " — skipping.");
    return;
  }

  const codeToBranch = {};                 // agent code -> branch
  const dbTotals     = {};                 // branch -> { ape }
  for (var i = 1; i < dbData.length; i++) {
    var code   = String(dbData[i][dbCodeCol]).trim();
    var branch = String(dbData[i][branchCol]).trim() || "(blank)";
    if (code) codeToBranch[code] = branch;
    if (!dbTotals[branch]) dbTotals[branch] = { ape: 0 };
    dbTotals[branch].ape += num(dbData[i][dbApeCol]);
  }

  // ── CLEANED_RAW side: locate columns, build RAW totals per (mapped) branch ──
  const rawData    = rawSheet.getDataRange().getValues();
  const rawHeaders = rawData[0];
  var rawCodeCol   = rawHeaders.indexOf("AGENT CODE");
  var rawApeCol    = rawHeaders.indexOf("MTD APE");
  if (rawCodeCol === -1) rawCodeCol = 1;   // CLEANED_RAW layout fallback: B = AGENT CODE
  if (rawApeCol  === -1) rawApeCol  = 6;   // CLEANED_RAW layout fallback: G = MTD APE

  const rawTotals = {};                    // branch -> { ape }
  for (var r = 1; r < rawData.length; r++) {
    var rCode = String(rawData[r][rawCodeCol]).trim();
    if (!rCode) continue;
    var rBranch = codeToBranch[rCode] || "(unmatched)";
    if (!rawTotals[rBranch]) rawTotals[rBranch] = { ape: 0 };
    rawTotals[rBranch].ape += num(rawData[r][rawApeCol]);
  }

  // ── Official per-branch MTD (validation baseline) ───────────────────────────
  // OFFICIAL_BRANCH_MTD is published by the Python pipeline from the consolidated
  // Unit Production Summary PDF, keyed by the exact Database BRANCH value.
  // Columns: BRANCH, OFFICIAL LABEL, MTD APE.
  const official = {};   // DB BRANCH (upper) -> official MTD APE
  const offSheet = ss.getSheetByName("OFFICIAL_BRANCH_MTD");
  if (offSheet && offSheet.getLastRow() > 1) {
    const od = offSheet.getDataRange().getValues();
    for (var oi = 1; oi < od.length; oi++) {
      var key = String(od[oi][0]).trim().toUpperCase();
      if (key) official[key] = num(od[oi][2]);
    }
  }
  const hasOfficial = Object.keys(official).length > 0;
  const officialFor = function (branch) {
    var v = official[String(branch).trim().toUpperCase()];
    return (v === undefined) ? null : v;
  };

  // ── Merge branches, compute diffs (incl. vs official) ───────────────────────
  const branches = {};
  Object.keys(dbTotals).forEach(function (b) { branches[b] = true; });
  Object.keys(rawTotals).forEach(function (b) { branches[b] = true; });

  const rows = Object.keys(branches).map(function (b) {
    var db  = dbTotals[b]  || { ape: 0 };
    var raw = rawTotals[b] || { ape: 0 };
    var off = officialFor(b);                       // null when not found
    var missing = (off === null);
    var tally;
    if (missing)                                             tally = "—";
    else if (Math.round((db.ape - off) * 100) === 0 &&
             Math.round((raw.ape - off) * 100) === 0)        tally = "✓ OK";
    else                                                     tally = "✗ CHECK";
    return {
      branch:   b,
      dbApe:    db.ape,
      rawApe:   raw.ape,
      diff:     db.ape - raw.ape,
      official: missing ? "" : off,
      dbOff:    missing ? "" : db.ape - off,
      rawOff:   missing ? "" : raw.ape - off,
      tally:    tally,
      mismatch: (tally === "✗ CHECK"),
      dev:      missing ? Math.abs(db.ape - raw.ape) : Math.abs(db.ape - off),
    };
  });

  // Sort: rows needing review first, then largest deviation, then branch name.
  rows.sort(function (a, b) {
    if (a.mismatch !== b.mismatch) return a.mismatch ? -1 : 1;
    var d = b.dev - a.dev;
    return d !== 0 ? d : (a.branch < b.branch ? -1 : 1);
  });

  // ── Write the recon sheet ───────────────────────────────────────────────────
  var reconSheet = ss.getSheetByName(RECON_SHEET);
  if (!reconSheet) reconSheet = ss.insertSheet(RECON_SHEET);
  reconSheet.clearContents();
  reconSheet.clearFormats();

  const header = hasOfficial
    ? ["BRANCH", "DB " + month + " APE", "RAW MTD APE", "OFFICIAL MTD APE",
       "DB - OFF", "RAW - OFF", "TALLY"]
    : ["BRANCH", "DB " + month + " APE", "RAW MTD APE", "DIFF (DB - RAW)"];
  const nCols = header.length;
  const out = [header];

  var totDb = 0, totRaw = 0, totOff = 0;
  rows.forEach(function (x) {
    out.push(hasOfficial
      ? [x.branch, x.dbApe, x.rawApe, x.official, x.dbOff, x.rawOff, x.tally]
      : [x.branch, x.dbApe, x.rawApe, x.diff]);
    totDb  += x.dbApe;
    totRaw += x.rawApe;
    totOff += (x.official === "" ? 0 : x.official);
  });
  out.push(hasOfficial
    ? ["TOTAL", totDb, totRaw, totOff, totDb - totOff, totRaw - totOff, ""]
    : ["TOTAL", totDb, totRaw, totDb - totRaw]);

  reconSheet.getRange(1, 1, out.length, nCols).setValues(out);

  // Formatting: header, number formats, TOTAL row, highlight rows needing review
  const lastRow = out.length;
  const numCols = hasOfficial ? 5 : 3;   // numeric columns start at col 2
  reconSheet.getRange(1, 1, 1, nCols)
    .setBackground("#1B3A8C").setFontColor("#ffffff").setFontWeight("bold");
  reconSheet.getRange(2, 2, lastRow - 1, numCols).setNumberFormat("#,##0.00");
  reconSheet.getRange(lastRow, 1, 1, nCols).setFontWeight("bold").setBackground("#EEF2F7");

  for (var k = 0; k < rows.length; k++) {
    var bad = hasOfficial ? rows[k].mismatch : (Math.round(rows[k].diff * 100) !== 0);
    if (bad) {
      reconSheet.getRange(k + 2, 1, 1, nCols).setBackground("#fde2e1");
    } else if (hasOfficial && rows[k].tally === "✓ OK") {
      reconSheet.getRange(k + 2, nCols, 1, 1).setBackground("#dcfce7");   // green TALLY cell
    }
  }
  reconSheet.setFrozenRows(1);
  reconSheet.autoResizeColumns(1, nCols);

  var mismatches = rows.filter(function (x) {
    return hasOfficial ? x.mismatch : (Math.round(x.diff * 100) !== 0);
  }).length;
  Logger.log("buildBranchApeReconciliation: wrote " + rows.length + " branch row(s) to " +
    RECON_SHEET + (hasOfficial ? "; OFFICIAL validation ON" : "; no OFFICIAL_BRANCH_MTD (DB vs RAW only)") +
    "; " + mismatches + " need review. DB=" + totDb.toFixed(2) + " RAW=" + totRaw.toFixed(2) +
    (hasOfficial ? " OFFICIAL=" + totOff.toFixed(2) : "") + ".");
}

/* =====================================================
   STEP 4: Email the branch production summary
   Ranked by MTD APE. Computed from Database <year> using
   the current report month detected from CLEANED_RAW!O1.
   Metrics per branch:
     - MTD APE        = sum of "<MONTH> APE"
     - YTD APE        = sum of "YTD IDSS"
     - Recruits       = sum of "<MONTH> REC"
     - Manpower       = total agents in branch
     - Active         = agents with "<MONTH> APE" > 0
     - Activity Ratio = Active / Manpower (%)
===================================================== */
function sendBranchSummaryEmail() {
  Logger.log("Starting sendBranchSummaryEmail");

  // First recipient is for testing. Add more to the array as needed.
  const RECIPIENTS = [
    "jlouisencinas@gmail.com", "plukfloroespiritu@gmail.com", "plukruthgutierrez@gmail.com",
  ];

  const NON_BRANCH = new Set(["", "FOR_DB_UPDATE", "UNKNOWN"]);

  const ss       = SpreadsheetApp.getActiveSpreadsheet();
  const dbSheet  = getDbSheet_(ss);
  const rawSheet = ss.getSheetByName("CLEANED_RAW");

  if (!dbSheet || !rawSheet) {
    Logger.log("sendBranchSummaryEmail: required sheets missing — skipping.");
    return;
  }

  // ── Detect month + date (same source the freeze step uses) ──────────────────
  const rawDate = rawSheet.getRange("O1").getValue();
  if (!(rawDate instanceof Date)) {
    Logger.log("sendBranchSummaryEmail: CLEANED_RAW!O1 is not a date — skipping.");
    return;
  }
  const tz             = ss.getSpreadsheetTimeZone();
  const month          = Utilities.formatDate(rawDate, tz, "MMM").toUpperCase();
  const reportDateLabel = Utilities.formatDate(rawDate, tz, "MMMM d, yyyy");
  const generatedAt    = Utilities.formatDate(new Date(), tz, "MMM d, yyyy 'at' h:mm a z");

  // ── Locate columns by header (resilient to reordering) ─────────────────────
  const data    = dbSheet.getDataRange().getValues();
  const headers = data[0];
  const idx     = (name) => headers.indexOf(name);

  const branchCol = idx("BRANCH");
  const apeCol    = idx(month + " APE");
  const recCol    = idx(month + " REC");
  const ytdCol    = idx("YTD IDSS");

  if (branchCol === -1 || apeCol === -1 || ytdCol === -1) {
    Logger.log("sendBranchSummaryEmail: missing required column(s) — skipping.");
    return;
  }
  if (recCol === -1) Logger.log('"' + month + ' REC" column not found — recruits will show 0.');

  const num = (v) => { const n = parseFloat(String(v).replace(/,/g, "")); return isNaN(n) ? 0 : n; };

  // ── Aggregate per branch ────────────────────────────────────────────────────
  const stats = {};
  for (let i = 1; i < data.length; i++) {
    const branch = String(data[i][branchCol]).trim();
    if (NON_BRANCH.has(branch)) continue;
    if (!stats[branch]) stats[branch] = { mtdApe: 0, ytdApe: 0, recruits: 0, manpower: 0, active: 0 };
    const s   = stats[branch];
    const ape = num(data[i][apeCol]);
    s.manpower++;
    s.mtdApe   += ape;
    s.ytdApe   += num(data[i][ytdCol]);
    s.recruits += recCol !== -1 ? num(data[i][recCol]) : 0;
    if (ape > 0) s.active++;
  }

  const branches = Object.keys(stats).sort((a, b) => stats[b].mtdApe - stats[a].mtdApe);
  if (branches.length === 0) { Logger.log("No branch rows found — skipping email."); return; }

  // ── Totals ──────────────────────────────────────────────────────────────────
  const totals = { mtdApe: 0, ytdApe: 0, recruits: 0, manpower: 0, active: 0 };
  branches.forEach(function(b) {
    const s = stats[b];
    totals.mtdApe   += s.mtdApe;
    totals.ytdApe   += s.ytdApe;
    totals.recruits += s.recruits;
    totals.manpower += s.manpower;
    totals.active   += s.active;
  });

  // ── Formatters ──────────────────────────────────────────────────────────────
  const reportYear  = Utilities.formatDate(rawDate, tz, "yyyy");

  const peso = function(n) {
    return Math.round(n).toLocaleString("en-PH");
  };
  const pct = function(active, manpower) {
    return manpower > 0 ? ((active / manpower) * 100).toFixed(1) + "%" : "&mdash;";
  };
  const ratioColor = function(r) {
    return r >= 50 ? "#16a34a" : r >= 30 ? "#d97706" : "#dc2626";
  };
  // Activity % shown as a colored dot + number (no fill pill — cleaner/professional)
  const ratioBadge = function(active, manpower) {
    if (manpower === 0) return '<span style="color:#9ca3af;">&mdash;</span>';
    const r   = (active / manpower) * 100;
    const col = ratioColor(r);
    return '<table cellpadding="0" cellspacing="0" style="margin:0 auto;"><tr>' +
      '<td style="padding-right:5px;vertical-align:middle;">' +
        '<span style="display:inline-block;width:9px;height:9px;border-radius:50%;background:' + col + ';"></span>' +
      '</td>' +
      '<td style="vertical-align:middle;">' +
        '<span style="font-size:13px;font-weight:700;color:' + col + ';">' + r.toFixed(1) + '%</span>' +
      '</td>' +
    '</tr></table>';
  };
  // Rank badge: gold / silver / bronze / outlined grey
  const rankBadge = function(i) {
    if (i === 0) return '<span style="display:inline-block;width:28px;height:28px;border-radius:50%;background:#F59E0B;color:#fff;font-size:12px;font-weight:800;text-align:center;line-height:28px;">1</span>';
    if (i === 1) return '<span style="display:inline-block;width:28px;height:28px;border-radius:50%;background:#94A3B8;color:#fff;font-size:12px;font-weight:800;text-align:center;line-height:28px;">2</span>';
    if (i === 2) return '<span style="display:inline-block;width:28px;height:28px;border-radius:50%;background:#B45309;color:#fff;font-size:12px;font-weight:800;text-align:center;line-height:28px;">3</span>';
    return '<span style="display:inline-block;width:28px;height:28px;border-radius:50%;border:2px solid #CBD5E1;color:#64748B;font-size:12px;font-weight:700;text-align:center;line-height:24px;">' + (i + 1) + '</span>';
  };

  // ── KPI Cards ───────────────────────────────────────────────────────────────
  // 2×2 table — no CSS transforms needed, works in all email clients on mobile
  const kpiCard = function(label, valueHtml, accentColor) {
    return '<td width="50%" style="padding:4px;">' +
      '<div style="background:#ffffff;border-top:3px solid ' + accentColor + ';border-radius:6px;' +
      'padding:12px 14px;border:1px solid #e2e8f0;border-top-width:3px;">' +
        '<div style="font-size:9px;font-weight:700;letter-spacing:0.8px;color:#94A3B8;' +
        'text-transform:uppercase;margin-bottom:8px;white-space:nowrap;">' + label + '</div>' +
        '<div style="font-size:18px;font-weight:800;color:#0f172a;line-height:1;">' + valueHtml + '</div>' +
      '</div></td>';
  };

  const overallR     = totals.manpower > 0 ? (totals.active / totals.manpower) * 100 : 0;
  const ratioDisplay = '<span style="color:' + ratioColor(overallR) + ';">' + pct(totals.active, totals.manpower) + '</span>';

  const kpiRow =
    '<table width="100%" cellpadding="0" cellspacing="0">' +
    '<tr>' +
      kpiCard("Total MTD APE",     peso(totals.mtdApe),                 "#1B3A8C") +
      kpiCard("Total YTD APE",     peso(totals.ytdApe),                 "#2563EB") +
    '</tr>' +
    '<tr>' +
      kpiCard(month + " Recruits", String(Math.round(totals.recruits)), "#059669") +
      kpiCard("Activity Ratio",    ratioDisplay,                        "#7C3AED") +
    '</tr>' +
    '</table>';

  // ── Branch rows ─────────────────────────────────────────────────────────────
  const maxMtdApe = stats[branches[0]].mtdApe || 1;
  const BAR_PX    = 130;
  let rows = "";

  branches.forEach(function(b, i) {
    const s     = stats[b];
    const barW  = Math.round((s.mtdApe / maxMtdApe) * BAR_PX);
    const rowBg = i % 2 === 0 ? "#ffffff" : "#f8fafc";

    const barHtml = barW > 0
      ? '<td width="' + barW + '" height="5" bgcolor="#1B3A8C" style="font-size:0;border-radius:3px 0 0 3px;"> </td>' +
        '<td width="' + (BAR_PX - barW) + '" height="5" bgcolor="#e2e8f0" style="font-size:0;border-radius:0 3px 3px 0;"> </td>'
      : '<td width="' + BAR_PX + '" height="5" bgcolor="#e2e8f0" style="font-size:0;border-radius:3px;"> </td>';

    rows +=
      '<tr style="background:' + rowBg + ';">' +
      // Rank
      '<td style="padding:12px 10px;border-bottom:1px solid #f1f5f9;text-align:center;white-space:nowrap;">' +
        rankBadge(i) +
      '</td>' +
      // Branch name
      '<td style="padding:12px 10px;border-bottom:1px solid #f1f5f9;">' +
        '<span style="font-size:14px;font-weight:700;color:#0f172a;">' + b + '</span>' +
      '</td>' +
      // MTD APE + inline bar
      '<td style="padding:12px 10px;border-bottom:1px solid #f1f5f9;width:170px;">' +
        '<div style="font-size:14px;font-weight:700;color:#0f172a;margin-bottom:7px;">' + peso(s.mtdApe) + '</div>' +
        '<table cellpadding="0" cellspacing="0"><tr>' + barHtml + '</tr></table>' +
      '</td>' +
      // YTD APE
      '<td style="padding:12px 10px;border-bottom:1px solid #f1f5f9;text-align:right;font-size:13px;font-weight:500;color:#475569;white-space:nowrap;">' +
        peso(s.ytdApe) +
      '</td>' +
      // Recruits — clean bold number, no pill
      '<td style="padding:12px 10px;border-bottom:1px solid #f1f5f9;text-align:center;font-size:14px;font-weight:800;color:#1d4ed8;">' +
        Math.round(s.recruits) +
      '</td>' +
      // Manpower
      '<td style="padding:12px 10px;border-bottom:1px solid #f1f5f9;text-align:center;">' +
        '<span style="font-size:14px;font-weight:600;color:#0f172a;">' + s.manpower + '</span>' +
      '</td>' +
      // Active
      '<td style="padding:12px 10px;border-bottom:1px solid #f1f5f9;text-align:center;">' +
        '<span style="font-size:14px;font-weight:700;color:#0f172a;">' + s.active + '</span>' +
      '</td>' +
      // Activity %
      '<td style="padding:12px 10px;border-bottom:1px solid #f1f5f9;text-align:center;">' +
        ratioBadge(s.active, s.manpower) +
      '</td>' +
      '</tr>';
  });

  // Totals row
  const totalRow =
    '<tr style="background:#fafbfc;">' +
    '<td style="padding:12px 10px;border-top:2px solid #1B3A8C;"></td>' +
    '<td style="padding:12px 10px;border-top:2px solid #1B3A8C;">' +
      '<span style="font-size:12px;font-weight:800;color:#475569;text-transform:uppercase;letter-spacing:0.8px;">All Branches</span>' +
    '</td>' +
    '<td style="padding:12px 10px;border-top:2px solid #1B3A8C;">' +
      '<div style="font-size:14px;font-weight:800;color:#1B3A8C;">' + peso(totals.mtdApe) + '</div>' +
    '</td>' +
    '<td style="padding:12px 10px;border-top:2px solid #1B3A8C;text-align:right;font-size:13px;font-weight:800;color:#475569;white-space:nowrap;">' +
      peso(totals.ytdApe) +
    '</td>' +
    '<td style="padding:12px 10px;border-top:2px solid #1B3A8C;text-align:center;font-size:14px;font-weight:800;color:#1d4ed8;">' +
      Math.round(totals.recruits) +
    '</td>' +
    '<td style="padding:12px 10px;border-top:2px solid #1B3A8C;text-align:center;">' +
      '<span style="font-size:14px;font-weight:800;color:#0f172a;">' + totals.manpower + '</span>' +
    '</td>' +
    '<td style="padding:12px 10px;border-top:2px solid #1B3A8C;text-align:center;">' +
      '<span style="font-size:14px;font-weight:800;color:#0f172a;">' + totals.active + '</span>' +
    '</td>' +
    '<td style="padding:12px 10px;border-top:2px solid #1B3A8C;text-align:center;">' +
      ratioBadge(totals.active, totals.manpower) +
    '</td>' +
    '</tr>';

  // ── Full HTML ────────────────────────────────────────────────────────────────
  const html =
    // Media queries: supported by Gmail iOS/Android app, Apple Mail, Samsung Mail.
    // .kc  = KPI card cells → 2×2 grid on mobile
    // .ew  = outer wrapper  → tighter padding on mobile
    // .hd  = header inner   → less padding on mobile
    // .rdp = report-date pill column → hidden on mobile (saves header space)
    // .kw  = KPI band       → tighter padding on mobile
    // .rp  = rankings panel → tighter padding on mobile
    // .bt  = branch table   → smaller font/padding on mobile
    // .ft  = footer         → tighter padding on mobile
    '<style>' +
    '@media only screen and (max-width:600px){' +
    '.ew{padding:14px 6px!important}' +
    '.hd{padding:18px 14px 14px!important}' +
    '.rdp{display:none!important}' +
    '.kw{padding:14px 10px!important}' +
    '.rp{padding:16px 10px 18px!important}' +
    '.bt th{padding:8px 4px!important;font-size:9px!important}' +
    '.bt td{padding:8px 4px!important;font-size:11px!important}' +
    '.ft{padding:12px 14px!important}' +
    '.ttl{font-size:19px!important}' +
    '}' +
    '</style>' +

    '<div class="ew" style="background:#E9EEF4;padding:28px 16px;font-family:Arial,Helvetica,sans-serif;">' +
    '<div style="max-width:680px;margin:0 auto;">' +

    // ── Header ──
    '<div style="background:#1B3A8C;border-radius:10px 10px 0 0;padding:0;">' +
      '<div style="background:rgba(255,255,255,0.12);height:4px;border-radius:10px 10px 0 0;"></div>' +
      '<div class="hd" style="padding:26px 32px 24px;">' +
        '<table width="100%" cellpadding="0" cellspacing="0"><tr>' +
          '<td style="vertical-align:top;">' +
            '<div style="font-size:10px;font-weight:700;letter-spacing:2.5px;' +
            'color:rgba(255,255,255,0.45);text-transform:uppercase;margin-bottom:6px;">Pru Life UK</div>' +
            '<div class="ttl" style="font-size:24px;font-weight:800;color:#ffffff;line-height:1.15;margin-bottom:6px;">' +
              'Branch Production Summary' +
            '</div>' +
            '<div style="font-size:12px;font-weight:600;color:rgba(255,255,255,0.7);margin-bottom:2px;">' +
              'Lazurite Keystone Life Area' +
            '</div>' +
            // Report date shown inline on mobile (pill is hidden)
            '<div style="font-size:11px;font-weight:600;color:rgba(255,255,255,0.6);margin-top:8px;">' +
              reportDateLabel +
            '</div>' +
          '</td>' +
          '<td class="rdp" style="vertical-align:middle;text-align:right;padding-left:20px;">' +
            '<table cellpadding="0" cellspacing="0" style="margin-left:auto;">' +
              '<tr><td style="background:rgba(255,255,255,0.12);border:1px solid rgba(255,255,255,0.2);' +
              'border-radius:8px;padding:10px 16px;text-align:center;white-space:nowrap;">' +
                '<div style="font-size:9px;font-weight:700;letter-spacing:1.5px;' +
                'color:rgba(255,255,255,0.55);text-transform:uppercase;margin-bottom:4px;">Report Date</div>' +
                '<div style="font-size:13px;font-weight:700;color:#ffffff;">' + reportDateLabel + '</div>' +
              '</td></tr>' +
            '</table>' +
          '</td>' +
        '</tr></table>' +
      '</div>' +
    '</div>' +

    // ── KPI Cards ──
    '<div class="kw" style="background:#EEF2F7;padding:20px 24px;border-left:1px solid #d1d9e0;border-right:1px solid #d1d9e0;">' +
      kpiRow +
    '</div>' +

    // ── Rankings Table ──
    '<div class="rp" style="background:#ffffff;padding:24px 28px 28px;' +
    'border-left:1px solid #d1d9e0;border-right:1px solid #d1d9e0;">' +

      '<table width="100%" cellpadding="0" cellspacing="0" style="margin-bottom:16px;"><tr>' +
        '<td style="vertical-align:middle;">' +
          '<span style="font-size:11px;font-weight:800;letter-spacing:1.5px;' +
          'color:#64748b;text-transform:uppercase;">Branch Performance Rankings</span>' +
        '</td>' +
        '<td style="text-align:right;vertical-align:middle;">' +
          '<span style="font-size:11px;color:#94a3b8;font-style:italic;">Ranked by MTD APE &nbsp;&mdash;&nbsp; ' + month + ' ' + reportYear + '</span>' +
        '</td>' +
      '</tr></table>' +

      // overflow-x lets the table scroll horizontally on narrow screens
      '<div style="overflow-x:auto;-webkit-overflow-scrolling:touch;">' +
      '<table class="bt" width="100%" cellpadding="0" cellspacing="0" style="border-collapse:collapse;min-width:540px;">' +
        '<thead>' +
          '<tr style="border-bottom:2px solid #e2e8f0;">' +
            '<th width="44"  style="padding:10px 10px;text-align:center;font-size:10px;font-weight:700;letter-spacing:0.5px;color:#64748b;text-transform:uppercase;white-space:nowrap;">#</th>' +
            '<th width="110" style="padding:10px 10px;text-align:left;font-size:10px;font-weight:700;letter-spacing:0.5px;color:#64748b;text-transform:uppercase;">Branch</th>' +
            '<th width="158" style="padding:10px 10px;text-align:left;font-size:10px;font-weight:700;letter-spacing:0.5px;color:#64748b;text-transform:uppercase;">MTD APE</th>' +
            '<th width="108" style="padding:10px 10px;text-align:right;font-size:10px;font-weight:700;letter-spacing:0.5px;color:#64748b;text-transform:uppercase;white-space:nowrap;">YTD APE</th>' +
            '<th width="54"  style="padding:10px 10px;text-align:center;font-size:10px;font-weight:700;letter-spacing:0.5px;color:#64748b;text-transform:uppercase;white-space:nowrap;">REC</th>' +
            '<th width="76"  style="padding:10px 10px;text-align:center;font-size:10px;font-weight:700;letter-spacing:0.5px;color:#64748b;text-transform:uppercase;white-space:nowrap;">Manpower</th>' +
            '<th width="62"  style="padding:10px 10px;text-align:center;font-size:10px;font-weight:700;letter-spacing:0.5px;color:#64748b;text-transform:uppercase;white-space:nowrap;">Active</th>' +
            '<th width="68"  style="padding:10px 10px;text-align:center;font-size:10px;font-weight:700;letter-spacing:0.5px;color:#64748b;text-transform:uppercase;white-space:nowrap;">Activity</th>' +
          '</tr>' +
        '</thead>' +
        '<tbody>' + rows + totalRow + '</tbody>' +
      '</table>' +
      '</div>' +
    '</div>' +

    // ── Footer ──
    '<div class="ft" style="background:#F8FAFC;border:1px solid #d1d9e0;border-top:none;' +
    'border-radius:0 0 10px 10px;padding:14px 28px;">' +
      '<table width="100%" cellpadding="0" cellspacing="0"><tr>' +
        '<td style="font-size:11px;color:#94a3b8;line-height:2;">' +
          '<strong style="color:#64748b;">Activity Ratio</strong>' +
          ' = active agents (MTD APE &gt; 0) &divide; total manpower' +
          ' &nbsp;&nbsp;' +
          '<span style="color:#16a34a;font-size:9px;">&#9679;</span> &ge;50%&nbsp;&nbsp;' +
          '<span style="color:#d97706;font-size:9px;">&#9679;</span> 30&ndash;49%&nbsp;&nbsp;' +
          '<span style="color:#dc2626;font-size:9px;">&#9679;</span> &lt;30%' +
          '<br>' +
          'Generated ' + generatedAt + ' &nbsp;&middot;&nbsp; IDSS Data Platform' +
        '</td>' +
      '</tr></table>' +
    '</div>' +

    '</div></div>';

  const subject = "[LKL] Branch Production Summary — " + reportDateLabel;

  MailApp.sendEmail({ to: RECIPIENTS.join(","), subject: subject, htmlBody: html });
  Logger.log("sendBranchSummaryEmail: sent to " + RECIPIENTS.join(", ") + " (" + branches.length + " branches).");
}

/* =====================================================
   TEST: Run this function directly from the Apps Script
   editor to send a test email without triggering the
   full pipeline. Requires CLEANED_RAW to have data
   from the last run (so the date cell O1 is populated).
===================================================== */
/* Manual: run the replay-safe phase from the editor — identical to what
   `python main.py --report-date <YYYYMMDD>` triggers. Expects CLEANED_RAW to
   already hold the old report (O1 = its report date). Sends no email. */
function testReplayPhase() {
  processReplayPhase();
}

function testBranchSummaryEmail() {
  sendBranchSummaryEmail();
}

/* =====================================================
   TEST: Build the BRANCH_APE_RECON sheet on demand without
   running the full pipeline. Requires CLEANED_RAW + the year's
   Database tab to hold current data (O1 date populated, month frozen).
===================================================== */
function testBranchApeReconciliation() {
  buildBranchApeReconciliation();
}

/* =====================================================
   HELPER: Mark a single agent as done in the queue
   Called automatically by the Claude workflow after
   each successful Prism fetch.
   Usage: pass ?agentCode=XXXXXXXX to the web app URL
===================================================== */
function markAgentDone(agentCode) {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const pendingSheet = ss.getSheetByName("PENDING_PRISM_UPDATE");
  if (!pendingSheet) return;

  const data = pendingSheet.getDataRange().getValues();
  for (let i = 1; i < data.length; i++) {
    if (String(data[i][0]).trim() === String(agentCode).trim()) {
      pendingSheet.getRange(i + 1, 3).setValue("DONE");
      Logger.log(`Marked agent ${agentCode} as DONE`);
      return;
    }
  }
}

/* =====================================================
   HELPER: Get all PENDING agents (for debugging /
   manual checks in the script editor)
===================================================== */
function getPendingAgents() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const pendingSheet = ss.getSheetByName("PENDING_PRISM_UPDATE");
  if (!pendingSheet) {
    Logger.log("PENDING_PRISM_UPDATE sheet does not exist.");
    return [];
  }

  const data = pendingSheet.getDataRange().getValues();
  const pending = data.slice(1).filter(r => r[2] === "PENDING");
  Logger.log(`Pending agents: ${JSON.stringify(pending)}`);
  return pending;
}
