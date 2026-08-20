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


def run_pipeline(use_ai_validation: bool = False, dry_run: bool = False) -> None:
    """
    Execute the full IDSS data pipeline end-to-end.

    Args:
        use_ai_validation: When True, run AI-based record validation
                           before saving (requires ANTHROPIC_API_KEY).
        dry_run: When True, run download → extract → transform → save CSV
                 locally, but SKIP the Drive upload, Apps Script trigger
                 (no email / no sheet write) and PRISM enrichment.
                 Safe for local testing — no production side effects.
    """
    start = datetime.now()
    logger.info("=" * 60)
    logger.info("IDSS Data Platform — Pipeline START")
    logger.info("=" * 60)

    # ── Step 0: Skip if the latest email report is already in the sheet ──────
    # Compare the latest report date in Gmail against CLEANED_RAW!O1 (the date
    # of the last report we processed). If the email's report date is not newer,
    # the report is already processed — skip the whole run before downloading.
    # (Bypassed in dry-run so you can re-test extraction on the current report.)
    if dry_run:
        logger.info("DRY RUN — bypassing the already-processed date check.")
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
    downloaded_files = download_latest_reports()

    if not downloaded_files:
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
                report_date = extract_report_date(pdf_path)
                logger.info(f"  Processing: {os.path.basename(pdf_path)} | Date: {report_date}")

                table_rows, orphan_rows = extract_raw_rows(pdf_path)
                df = build_dataframe(table_rows, orphan_rows, report_date)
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
        logger.info(f"  CSV written to : {csv_path}")
        logger.info("  Skipped: Drive upload, Apps Script trigger (email + sheet write), PRISM.")
        logger.info("=" * 60)
        return

    # ── Step 5: CLOUD — Upload to Drive & trigger Apps Script (ingest phase) ──
    logger.info("[5/7] Uploading to Google Drive and triggering Apps Script (ingest)...")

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

    # "ingest" phase only: refresh CLEANED_RAW, queue delisted agents, append
    # UNKNOWN agents + build PENDING_PRISM_UPDATE. Deliberately does NOT freeze
    # month values, rebuild BRANCH_APE_RECON, or send the summary email yet —
    # those happen in the "finalize" phase below, AFTER PRISM enrichment, so
    # they reflect enriched data instead of running one cycle stale.
    ingest_ok = trigger_apps_script(config.WEBAPP_URL, phase="ingest")

    # ── Step 6: PRISM — Enrich new agents ────────────────────────────────────
    # The ingest phase above creates PENDING_PRISM_UPDATE with any new agents
    # flagged BRANCH = FOR_DB_UPDATE. We now fetch their details from Prism and
    # write them back to Database 2026.
    if ingest_ok and config.SPREADSHEET_ID and config.PRISM_USERNAME and config.PRISM_PASSWORD:
        logger.info("[6/7] Running PRISM agent enrichment...")
        prism_result = run_prism_update(
            spreadsheet_id=config.SPREADSHEET_ID,
            prism_username=config.PRISM_USERNAME,
            prism_password=config.PRISM_PASSWORD,
            headless=True,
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
        if not ingest_ok:
            logger.warning("[6/7] Skipping PRISM enrichment — Apps Script ingest phase failed.")
        else:
            logger.info(
                "[6/7] Skipping PRISM enrichment — "
                "SPREADSHEET_ID / PRISM_USERNAME / PRISM_PASSWORD not configured."
            )

    # ── Step 7: CLOUD — Trigger Apps Script (finalize phase) ──────────────────
    # Freezes month values, rebuilds BRANCH_APE_RECON, and sends the branch
    # summary email — using whatever Database 2026 state exists NOW, i.e.
    # including PRISM enrichment if it ran above. Runs even if PRISM enrichment
    # itself was skipped/unconfigured (finalize just uses current data); only
    # skipped if the ingest phase itself failed, since finalize depends on
    # CLEANED_RAW/Database 2026 being in the state ingest just put them in.
    if ingest_ok:
        logger.info("[7/7] Finalizing: freezing values, rebuilding recon, sending summary email...")
        trigger_apps_script(config.WEBAPP_URL, phase="finalize")
    else:
        logger.warning("[7/7] Skipping finalize — Apps Script ingest phase failed.")

    # Clean up staging directories
    for directory in (config.BRANCH_DIR, config.UNIT_DIR):
        cleanup_directory(directory, keep_filename=None)

    elapsed = (datetime.now() - start).total_seconds()
    logger.info("=" * 60)
    logger.info(f"IDSS Data Platform — Pipeline COMPLETE ({elapsed:.1f}s)")
    logger.info(f"Output: {csv_path}")
    logger.info("=" * 60)
