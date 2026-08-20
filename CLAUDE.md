# IDSS Data Platform

Automates a previously fully-manual monthly/report cycle: pull branch & unit
production report ZIPs from Gmail → extract password-protected ZIPs → parse
PDF tables → clean/dedupe into a consolidated CSV → upload to Google Drive →
trigger a Google Apps Script that updates the Google Sheets "database" (a
formatted table also feeding a Sheets dashboard) → email a branch summary.

Read [README.md](README.md) first for the high-level architecture diagram and
local/Cloud Run run instructions. This file covers things the README doesn't:
operational gotchas, where things actually live, and conventions to follow.

## Two runtimes, two repos of truth — know which one you're editing

1. **Python pipeline** (`main.py` → `pipelines/idss_pipeline.py` → `services/*`,
   `connectors/*`, `integrations/*`) — this repo, fully version-controlled.
   Runs on GitHub Actions (`.github/workflows/idss-pipeline.yml`, every 3h,
   Manila time) or locally/Cloud Run. Downloads from Gmail, parses PDFs,
   writes the CSV, uploads to Drive, then POSTs to the Apps Script Web App.

2. **Google Apps Script** — lives in Google Drive / the Apps Script editor,
   **not** natively version-controlled by Google.
   - `appscript.js` (this repo, mirrors the "LKL DATABASE AUTOMATION" project,
     bound to the Database spreadsheet) — receives the POST from
     `integrations/apps_script.py`, updates `Database 2026` / `CLEANED_RAW`,
     queues delisted/new agents, builds `BRANCH_APE_RECON`, emails the branch
     summary. **This is the only Apps Script project still in active use.**
   - `apps-script/idss_listener_realtime.gs` (this repo, mirrors the "IDSS
     Email Listener" project, deployed under `plukfloroespiritu@gmail.com`) —
     **RETIRED as of 2026-08-20.** Was a Gmail Pub/Sub push listener meant to
     dispatch `idss-pipeline.yml` within 2-5s of the 4th branch report email
     arriving, as a latency optimization on top of the GitHub Actions cron.
     A broken template literal (`${${branch}`) silently killed it for ~2
     months, and because it never got acked, Pub/Sub kept redelivering every
     branch-report notification forever, driving the Google account toward
     its 1000-simultaneous-execution ceiling. The pipeline's data was never
     at risk (the 3-hourly cron kept running regardless) but the incident is
     why this project is being decommissioned rather than just re-fixed — see
     the file's own header for the retirement checklist and rationale. **The
     GitHub Actions cron in `.github/workflows/idss-pipeline.yml` is now the
     sole trigger path.** Don't propose reviving the listener, and don't
     treat the file as something to keep patching — it's kept in the repo
     purely as a record of what the incident was and how it was shut down.

   **`appscript.js` is not authoritative in this repo — the Apps Script
   editor is.** It's mirrored here so changes are reviewable and so a bug
   like the listener incident above can't hide invisibly in Drive again.
   **After editing it, you must manually paste the change into the live
   Apps Script project** (Extensions → Apps Script from the bound Sheet) —
   there is no push/deploy tooling wired up. After pasting, run a function
   once from the editor before walking away — the editor's Run button
   parses+type-checks live and will catch a syntax error immediately, which
   is exactly what didn't happen with the listener.

## Key data flows / sheet layout (Database spreadsheet)

The Database spreadsheet (`LKL_DATABASE_2026`) has 8 tabs (a 9th, `LOV`, is
being retired — see below):

- `Database 2026` — the master agent table (hundreds of active agents, not a
  handful — don't trust a low row count from a partial/markdown export of
  this sheet). Columns: `NO`, `BRANCH`, `BM NAME`, `UM NAME`,
  `RECRUITER CODE`, `RECRUITER NAME`, `AGENT CODE`, `AGENT NAME`,
  `FIRST NAME BASIS`, `DATE APPOINTED`, `BIRTHDATE`, per-month frozen columns
  (`<MON> CC`, `<MON> APE`, `<MON> REC`), `TOTAL CC`, `TOTAL APE`,
  `TOTAL RECRUITS`, `YTD IDSS`, `NAP IDSS`, `AGENT TYPE`, `IS_ROOKIE`, and a
  **current-month-only** column literally named after the month (e.g.
  `AUGUST PR`) — this is intentional, not a bug to "fix" by deriving it
  dynamically; leave it as a plain hardcoded label.
- `CLEANED_RAW` — the latest parsed+cleaned CSV, re-written each run. Column
  `O1` holds the report date and is the source of truth for "which month are
  we in" across every downstream step (both Python and Apps Script derive the
  month from here, not from `datetime.now()`).
- `PENDING_PRISM_UPDATE` — new agents (`BRANCH = FOR_DB_UPDATE`) queued for
  enrichment from the PRISM portal (`services/prism_service.py`, OTP-gated
  login via `plukfloroespiritu` Gmail, see `scripts/generate_prism_otp_token.py`).
  While an agent sits here, their production isn't attributed to any branch
  yet — this is a direct, expected source of `BRANCH_APE_RECON` mismatches
  until the enrichment completes; check this queue before assuming a recon
  gap is a parsing bug.
- `PENDING_TERMINATION_CHECK` — agents whose name ended with `*` in the IDSS
  report (delisted candidates). **Never auto-deleted** — `*` alone isn't
  proof of termination. Verified against PRISM via `scripts/audit_terminated.py
  --queue`, then `scripts/delete_terminated.py --commit` (dry-run by default)
  only deletes rows PRISM confirms as TERMINATED/RESIGNED/CANCELLED.
- `TERMINATED_AUDIT` — write target of `scripts/audit_terminated.py`
  (`AGENT CODE`, `AGENT NAME`, `STATUS`, `TERMINATED`, `CHECKED_AT`); what
  `delete_terminated.py` reads to decide what to delete from `Database 2026`.
- `Agent Masterlist` — a separate, standalone-populated reference list (not
  written by anything in the daily pipeline or by `audit_terminated.py`'s
  current code path — treat its exact provenance as slightly uncertain,
  confirm before relying on it for anything load-bearing). Functions as a
  one-time/occasional check to help identify delisted agents; not part of
  the automated flow.
- `BRANCH_APE_RECON` — reconciles DB `<MONTH> APE` vs `CLEANED_RAW` MTD APE
  vs `OFFICIAL_BRANCH_MTD` (published by the Python pipeline from the
  Unit Production Summary PDF) per branch, to catch double-counts or missed
  agents. Rebuilt every Apps Script run. **This is a real, working
  data-quality signal** — a persistent `✗ CHECK` on a branch is worth
  investigating (check `PENDING_PRISM_UPDATE` first; if that doesn't fully
  explain the gap, trace the branch's numbers back through
  `services/pdf_service.py` / `services/transform_service.py` against the
  actual downloaded report PDF for that date — there's precedent for a
  PDF-row-capture bug causing exactly this kind of mismatch, see git history
  "Fix double-counted APE from duplicate PDF row capture").
- `LOV` — a static month-start/month-end lookup table. **Dead**:
  `freezeMonthlyRecCount()` in `appscript.js` computes the month window in
  code now (see its comments) and nothing else in the workbook or codebase
  references this sheet (verified: no formula in any other tab points at
  it). Slated for deletion; it may already be gone by the time you read
  this — if you find it still present, it's safe to delete, pending only
  its Sheets protection being lifted by the sheet's actual owner (the
  pipeline's service account doesn't have permission to remove
  protection).
- `OFFICIAL_BRANCH_MTD` — per-branch official MTD APE from the Unit
  Production Summary PDF, published by the Python pipeline before the Apps
  Script run so `BRANCH_APE_RECON` can use it as ground truth.

## Conventions worth following

- Month/date logic derives from the report's own date (`CLEANED_RAW!O1` in
  Apps Script, the PDF-parsed report date in Python) — never from wall-clock
  "today". The pipeline can run hours or days after the report date.
- Google Sheets writes are batched (`getRange(...).setValues(...)`) rather
  than cell-by-cell, both for quota reasons and because Apps Script has no
  transactions — a half-written batch is the failure mode to design against.
- Destructive-looking steps (agent removal) are two-phase: queue → external
  verification → explicit `--commit`. Don't collapse this into a single step
  even if it seems safe in a given case.
- `dry_run=True` on `run_pipeline()` stops before Drive upload / Apps Script
  trigger / PRISM — use it for local testing of extraction/transform changes.

## Where things run

- **GitHub Actions** (`idss-pipeline.yml`) is the sole trigger path — every
  3h, gated by `scripts/check_branch_emails.py` (skips the run if not all 4
  branch emails have arrived yet), plus manual `workflow_dispatch`. Treat
  this as the thing to reason about when asking "when/how does a run start."
- **Cloud Run / Cloud Scheduler** is documented in the README as an
  alternative deployment target; check which one is actually active before
  assuming the other isn't running too (avoid double-processing).
- **The Apps Script Gmail listener** (`apps-script/idss_listener_realtime.gs`)
  is retired — see the note above. It is no longer deployed/watching Gmail;
  don't design around it existing.

## Secrets

Real secrets (`GMAIL_TOKEN_JSON`, `PRISM_PASSWORD`, `GITHUB_TOKEN`, etc.) live
in GitHub Actions Secrets, Apps Script Script Properties, or `.env` locally —
never in this repo. `.env.example` documents the shape without values.
