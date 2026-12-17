"""
pipelines/idss_pipeline.py
---------------------------
ORCHESTRATION LAYER — IDSS Data Platform main pipeline.

Coordinates all layers in sequence:
  1. CLOUD  — Ingest ZIPs from Gmail
  2. DATA   — Extract & transform PDF data
  3. AI     — Validate and summarize (optional)
  4. CLOUD  — Upload CSV to Google Drive
  5. CLOUD  — Trigger Apps Script to refresh Sheets

Architecture:
  Gmail → ZIP → PDF → DataFrame → CSV → Drive → Apps Script
"""

import os
from datetime import datetime, timedelta

import pandas as pd

from connectors.drive_connector import upload_file
from connectors.gmail_connector import (
    BRANCH_REGEX,
    UNIT_REGEX,
    fetch_latest_messages,
    get_gmail_service,
)
from connectors.sheets_connector import read_cell, replace_sheet_values
from core import config
from core.logger import get_logger
from integrations.apps_script import trigger_apps_script
from services.ai_service import summarize_report_with_ai, validate_and_fix_with_ai
from services.ingestion_service import download_latest_reports
from services.pdf_service import extract_raw_rows, extract_report_date
from services.prism_service import run_prism_update
from services.summary_service import (
    find_consolidated_summary,
    official_by_db_branch,
    parse_branch_mtd,
)
from services.transform_service import build_dataframe, finalize_consolidated
from services.zip_service import extract_zip, list_pdfs
from storage.local_storage import cleanup_directory, save_csv

logger = get_logger(__name__)


# ─── Pre-check: is the latest email report already processed? ──────────────────

def _to_yyyymmdd(v) -> str | None:
    """Normalize a date value (Sheets serial number or string) to 'YYYYMMDD'."""
    if v is None or v == "":
        return None
    # Google Sheets serial date number (days since 1899-12-30)
    if isinstance(v, (int, float)):
        return (datetime(1899, 12, 30) + timedelta(days=float(v))).strftime("%Y%m%d")
    s = str(v).strip()
    if not s:
        return None
    for fmt in ("%Y%m%d", "%B %d, %Y", "%b %d, %Y", "%m/%d/%Y", "%Y-%m-%d", "%m/%d/%y"):
        try:
            return datetime.strptime(s, fmt).strftime("%Y%m%d")
        except ValueError:
            continue
    # Fallback: numeric string serial
    try:
        return (datetime(1899, 12, 30) + timedelta(days=float(s))).strftime("%Y%m%d")
    except (ValueError, TypeError):
        return None


def _latest_email_report_date() -> str | None:
    """Latest report date (YYYYMMDD) across Branch + Unit emails — metadata only."""
    service = get_gmail_service(
        credentials_path=config.CREDENTIALS_PATH,
        token_path=config.TOKEN_PATH,
        scopes=config.GMAIL_SCOPES,
    )
    _, branch_date = fetch_latest_messages(
        service, BRANCH_REGEX, config.BRANCH_SUBJECT_QUERY, max_messages=config.MAX_MESSAGES
    )
    _, unit_date = fetch_latest_messages(
        service, UNIT_REGEX, config.UNIT_SUBJECT_QUERY, max_messages=config.MAX_MESSAGES
    )
    dates = [d for d in (branch_date, unit_date) if d]
    return max(dates) if dates else None


def _sheet_last_report_date() -> str | None:
    """The last processed report date from CLEANED_RAW!O1 (YYYYMMDD)."""
    if not config.SPREADSHEET_ID:
        return None
    raw = read_cell(config.SPREADSHEET_ID, "CLEANED_RAW!O1", unformatted=True)
    return _to_yyyymmdd(raw)


def run_pipeline(
    use_ai_validation: bool = False,
    dry_run: bool = False,
    report_date: str | None = None,
) -> None:
    """
    Execute the full IDSS data pipeline end-to-end.

    Args:
        use_ai_validation: When True, run AI-based record validation
                           before saving (requires ANTHROPIC_API_KEY).
        dry_run: When True, run download → extract → transform → save CSV
                 locally, but SKIP the Drive upload, Apps Script trigger
                 (no email / no sheet write) and PRISM enrichment.
                 Safe for local testing — no production side effects.
        report_date: Replay mode. When given ("YYYYMMDD"), process THAT
                 report date instead of the latest one in Gmail. This
                 bypasses the already-processed check, clears the staging
                 dirs first, aborts if the parsed PDFs disagree with the
                 requested date, skips PRISM, and runs the Apps Script
                 "replay" phase so no summary email is sent and the
                 non-month-scoped YTD IDSS / NAP IDSS columns are left
                 alone. Note it DOES overwrite CLEANED_RAW and
                 OFFICIAL_BRANCH_MTD with the replayed month — the next
                 scheduled run restores them.
    """
    start = datetime.now()
    logger.info("=" * 60)
    logger.info("IDSS Data Platform — Pipeline START")
    if report_date:
        logger.info(f"REPLAY MODE — processing report date {report_date}")
    logger.info("=" * 60)

    # ── Step 0: Skip if the latest email report is already in the sheet ──────
    # Compare the latest report date in Gmail against CLEANED_RAW!O1 (the date
    # of the last report we processed). If the email's report date is not newer,
    # the report is already processed — skip the whole run before downloading.
    # (Bypassed in dry-run so you can re-test extraction on the current report.)
    if dry_run:
        logger.info("DRY RUN — bypassing the already-processed date check.")
    elif report_date:
        logger.info(
            f"REPLAY {report_date} — bypassing the already-processed date check "
            "(re-processing an old report on purpose)."
        )
    else:
        try:
            email_date = _latest_email_report_date()
            sheet_date = _sheet_last_report_date()
            logger.info(
                f"Date check — latest email report: {email_date or 'none'} | "
                f"sheet CLEANED_RAW!O1: {sheet_date or 'none'}"
            )
            if email_date and sheet_date and email_date <= sheet_date:
                logger.info(
                    f"Report {email_date} is already processed (sheet date {sheet_date}). "
                    "Nothing new — skipping pipeline."
                )
                return
        except Exception as e:
            logger.warning(f"Date pre-check failed ({e}); proceeding with pipeline anyway.")

    # ── Step 1: CLOUD — Download from Gmail ──────────────────────────────────
    logger.info("[1/5] Downloading IDSS reports from Gmail...")

    if report_date:
        # A replay MUST start from empty staging dirs. Step 2 below processes
        # every ZIP it finds in them and concatenates the results, and
        # find_consolidated_summary() os.walk()s UNIT_DIR for the first
        # "*Consolidated*" PDF it finds — so a leftover ZIP or extracted
        # folder from an earlier run would silently mix another report date
        # (or another month's official MTD) into this one.
        for directory in (config.BRANCH_DIR, config.UNIT_DIR):
            cleanup_directory(directory, keep_filename=None)
        logger.info("REPLAY — cleared branch/unit staging directories first.")

    downloaded_files = download_latest_reports(report_date=report_date)

    if not downloaded_files:
        if report_date:
            logger.error(
                f"REPLAY {report_date} — no ZIPs downloaded for that report date. "
                "Check that the Branch/Unit report emails for it are still in Gmail."
            )
        else:
            logger.info("No new files downloaded. Pipeline complete (nothing to process).")
        return

    logger.info(f"Downloaded {len(downloaded_files)} ZIP file(s): {downloaded_files}")

    # ── Step 2: DATA — Extract & Transform ───────────────────────────────────
    logger.info("[2/5] Extracting and transforming PDF data...")

    all_dfs = []

    for directory in (config.BRANCH_DIR, config.UNIT_DIR):
        zip_files = sorted(
            [
                f for f in os.listdir(directory)
                if f.lower().endswith(".zip") and not f.lower().endswith(".part")
            ],
            key=lambda f: os.path.getmtime(os.path.join(directory, f)),
        )

        for zip_file in zip_files:
            zip_path = os.path.join(directory, zip_file)
            extract_dir = os.path.join(directory, f"extracted_{os.path.splitext(zip_file)[0]}")
            os.makedirs(extract_dir, exist_ok=True)

            logger.info(f"  Extracting: {zip_file}")
            extract_zip(zip_path, extract_dir, password=config.ZIP_PASSWORD)

            pdf_files = list_pdfs(extract_dir)
            if not pdf_files:
                logger.warning(f"  No matching PDFs found in {extract_dir}")
                continue

            for pdf_path in pdf_files:
                # NB: a distinct name — must not shadow the report_date
                # parameter, which the replay checks below depend on.
                pdf_report_date = extract_report_date(pdf_path)
                logger.info(
                    f"  Processing: {os.path.basename(pdf_path)} | Date: {pdf_report_date}"
                )

                table_rows, orphan_rows = extract_raw_rows(pdf_path)
                df = build_dataframe(table_rows, orphan_rows, pdf_report_date)
                all_dfs.append(df)

            # Clean up the ZIP after processing
            os.remove(zip_path)
            logger.info(f"  Deleted ZIP: {zip_file}")

    if not all_dfs:
        logger.warning("No data frames extracted. Aborting pipeline.")
        return

    # ── Step 3: AI — Validate (optional) ────────────────────────────────────
    if use_ai_validation:
        logger.info("[3/5] Running AI validation on extracted records...")
        validated_dfs = []
        for df in all_dfs:
            records = df.to_dict(orient="records")
            validated = validate_and_fix_with_ai(records)
            validated_dfs.append(pd.DataFrame(validated))
        all_dfs = validated_dfs
    else:
        logger.info("[3/5] AI validation skipped (set use_ai_validation=True to enable).")

    # ── Step 4: DATA — Consolidate and Save CSV ───────────────────────────────
    logger.info("[4/5] Consolidating and saving CSV...")
    final_df = pd.concat(all_dfs, ignore_index=True)
    final_df = finalize_consolidated(final_df)

    # Derive output filename from the date column header
    # (all known fixed columns are excluded; what remains is the date header)
    known_cols = {
        "UNIT", "AGENT CODE", "AGENT NAME",
        "CC", "APE", "MTD CC", "MTD APE", "YTD APE",
        "LAPSES", "NAP", "YTD CC", "NET CC", "", "  ",
    }
    date_cols = [c for c in final_df.columns if c not in known_cols]
    report_date_str = date_cols[0] if date_cols else "unknown"

    try:
        clean_date = datetime.strptime(report_date_str, "%B %d, %Y").strftime("%Y%m%d")
    except ValueError:
        clean_date = report_date_str.replace(" ", "_")

    # Which year's Database tab this report belongs to. Taken from the
    # report's OWN date, never datetime.now() — the December 31 report does
    # not arrive until early January, so a January run can legitimately
    # belong to the previous year's tab. Resolved here, before anything is
    # uploaded, so an unreadable date stops the run while it is still free.
    try:
        db_sheet = config.db_sheet_name(clean_date)
    except ValueError:
        raise RuntimeError(
            "Cannot tell which Database tab this report belongs to — the "
            f"parsed report date is {report_date_str!r}. Nothing has been "
            "uploaded to Drive or written to Sheets."
        )
    report_year = clean_date[:4]
    logger.info(f"Target database tab: {db_sheet}")

    # Replay safety: the PDFs themselves must agree with the date we asked for.
    # If they do not, something other than the requested report got staged, and
    # continuing would write the wrong month's figures into Database 2026.
    if report_date and clean_date != report_date:
        raise RuntimeError(
            f"Replay aborted — requested report date {report_date} but the "
            f"parsed PDFs report {clean_date!r}. Nothing has been uploaded to "
            "Drive or written to Sheets."
        )

    csv_filename = f"Consolidated_Report_{clean_date}.csv"
    csv_path = os.path.join(config.OUTPUT_DIR, csv_filename)
    save_csv(final_df, csv_path)

    # Optional AI summary
    if config.ANTHROPIC_API_KEY:
        summary_meta = {
            "report_date": report_date_str,
            "total_agents": len(final_df),
            "total_APE": float(final_df["APE"].sum()),
            "total_CC": float(final_df["CC"].sum()),
        }
        summary = summarize_report_with_ai(summary_meta)
        if summary:
            logger.info(f"AI Report Summary:\n{summary}")

    # ── Step 4b: Official per-branch MTD from the consolidated summary ────────
    # The Unit Production Reports email ships a "*Consolidated*" PDF with an
    # authoritative per-branch subtotal. Parse it as a validation baseline for
    # BRANCH_APE_RECON (Official vs DB vs RAW). Read-only; skipped if absent.
    official_by_branch = {}   # DB BRANCH -> {'label','mtd_ape'}
    summary_pdf = find_consolidated_summary(config.UNIT_DIR)
    if summary_pdf:
        official_by_branch = official_by_db_branch(parse_branch_mtd(summary_pdf))
        logger.info(
            f"Official summary parsed: {os.path.basename(summary_pdf)} "
            f"({len(official_by_branch)} LKL branch(es) matched)."
        )
        for db_branch, info in official_by_branch.items():
            logger.info(f"  official MTD {db_branch}: {info['mtd_ape']:,.2f}")
    else:
        logger.info("No '*Consolidated*' summary PDF found — skipping official validation.")

    # ── DRY RUN: stop here — no Drive upload, no Apps Script, no PRISM ─────────
    if dry_run:
        logger.info("=" * 60)
        logger.info("DRY RUN — stopping before any production side effects.")
        logger.info(f"  Rows extracted : {len(final_df)}")
        logger.info(f"  Report date    : {report_date_str}")
        logger.info(f"  Database tab   : {db_sheet}")
        logger.info(f"  CSV written to : {csv_path}")
        logger.info("  Skipped: Drive upload, Apps Script trigger (email + sheet write), PRISM.")
        logger.info("=" * 60)
        # Clear staging even on a dry run. The end-of-run cleanup below is never
        # reached from here, and find_consolidated_summary() os.walk()s UNIT_DIR
        # for the FIRST "*Consolidated*" PDF — so a dry run of an old report that
        # left its summary behind would make the next run validate the current
        # month against that stale summary.
        for directory in (config.BRANCH_DIR, config.UNIT_DIR):
            cleanup_directory(directory, keep_filename=None)
        return

    # ── Step 5: CLOUD — Upload to Drive & Trigger Apps Script ─────────────────
    logger.info("[5/5] Uploading to Google Drive and triggering Apps Script...")

    upload_file(
        local_path=csv_path,
        folder_id=config.DRIVE_FOLDER_ID,
        client_secret_path=config.CLIENT_SECRET_PATH,
        cred_path=config.DRIVE_CRED_PATH,
    )

    # Publish official branch MTD BEFORE the Apps Script runs, so the recon
    # (BRANCH_APE_RECON) can read OFFICIAL_BRANCH_MTD in the same cycle. Rows are
    # keyed by the exact Database BRANCH value for an unambiguous match.
    if official_by_branch and config.SPREADSHEET_ID:
        values = [["BRANCH", "OFFICIAL LABEL", "MTD APE"]] + [
            [db_branch, info["label"], info["mtd_ape"]]
            for db_branch, info in official_by_branch.items()
        ]
        replace_sheet_values(config.SPREADSHEET_ID, "OFFICIAL_BRANCH_MTD", values)

    # A replay runs the "replay" phase: it refreshes CLEANED_RAW, re-freezes the
    # replayed month's own columns and rebuilds BRANCH_APE_RECON, but does NOT
    # send the branch summary email, does NOT touch the non-month-scoped
    # YTD IDSS / NAP IDSS columns, and does NOT queue delisted or unknown
    # agents off a months-old report. See processReplayPhase() in appscript.js.
    apps_script_ok = trigger_apps_script(
        config.WEBAPP_URL,
        phase="replay" if report_date else None,
        year=report_year,
    )

    # ── Step 6: PRISM — Enrich new agents ────────────────────────────────────
    # The Apps Script (step 5) creates PENDING_PRISM_UPDATE with any new agents
    # flagged BRANCH = FOR_DB_UPDATE. We now fetch their details from Prism and
    # write them back to Database 2026.
    if report_date:
        # No PRISM on a replay: the replay phase never queues new agents, so
        # there is nothing legitimate to enrich, and enriching off a months-old
        # report would overwrite current Database 2026 rows with stale details.
        logger.info("[6/6] Skipping PRISM enrichment — replay run.")
    elif apps_script_ok and config.SPREADSHEET_ID and config.PRISM_USERNAME and config.PRISM_PASSWORD:
        logger.info("[6/6] Running PRISM agent enrichment...")
        prism_result = run_prism_update(
            spreadsheet_id=config.SPREADSHEET_ID,
            prism_username=config.PRISM_USERNAME,
            prism_password=config.PRISM_PASSWORD,
            headless=True,
            db_sheet=db_sheet,
        )
        updated   = len(prism_result.get("updated", []))
        not_found = len(prism_result.get("not_found", []))
        errors    = len(prism_result.get("errors", []))
        logger.info(
            f"PRISM enrichment done — "
            f"updated: {updated}, not_found: {not_found}, errors: {errors}"
        )
        if prism_result.get("not_found"):
            logger.warning(
                "Agents not found in Prism: "
                + ", ".join(a["agent_code"] for a in prism_result["not_found"])
            )
        if prism_result.get("errors"):
            logger.error(
                "Agents with errors: "
                + ", ".join(
                    f"{a['agent_code']} ({a['error']})"
                    for a in prism_result["errors"]
                )
            )
    else:
        if not apps_script_ok:
            logger.warning("[6/6] Skipping PRISM enrichment — Apps Script trigger failed.")
        else:
            logger.info(
                "[6/6] Skipping PRISM enrichment — "
                "SPREADSHEET_ID / PRISM_USERNAME / PRISM_PASSWORD not configured."
            )

    # Clean up staging directories
    for directory in (config.BRANCH_DIR, config.UNIT_DIR):
        cleanup_directory(directory, keep_filename=None)

    elapsed = (datetime.now() - start).total_seconds()
    logger.info("=" * 60)
    logger.info(f"IDSS Data Platform — Pipeline COMPLETE ({elapsed:.1f}s)")
    logger.info(f"Output: {csv_path}")
    if report_date:
        logger.warning(
            f"REPLAY {report_date} complete. CLEANED_RAW and OFFICIAL_BRANCH_MTD "
            "now hold the REPLAYED month, not the current one — BRANCH_APE_RECON "
            "and the dashboard read from them. Re-run the current report (or wait "
            "for the next scheduled run) to restore them."
        )
    logger.info("=" * 60)
