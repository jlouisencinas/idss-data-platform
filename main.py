"""
main.py
--------
IDSS Data Platform — Entry point.

Run this file to execute the full pipeline:
    python main.py

Optional flags:
    --ai             Enable AI-powered record validation (requires ANTHROPIC_API_KEY)
    --ingest         Run ingestion step only (download ZIPs, skip processing)
    --dry-run        Local test — stop before any production side effect
    --report-date    Replay an OLD report date (YYYYMMDD) instead of the latest
"""

import argparse
import sys
from datetime import datetime

from core.logger import get_logger
from pipelines.idss_pipeline import run_pipeline
from services.ingestion_service import download_latest_reports

logger = get_logger("idss-data-platform")


def parse_args():
    parser = argparse.ArgumentParser(
        description="IDSS Data Platform — automated report extraction pipeline"
    )
    parser.add_argument(
        "--ai",
        action="store_true",
        help="Enable AI-powered record validation via Claude API",
    )
    parser.add_argument(
        "--ingest",
        action="store_true",
        help="Run ingestion only (download ZIPs from Gmail, skip processing)",
    )
    parser.add_argument(
        "--dry-run",
        action="store_true",
        help="Local test: download + extract + transform + save CSV, but skip "
             "Drive upload, Apps Script trigger (no email/sheet write) and PRISM.",
    )
    parser.add_argument(
        "--report-date",
        metavar="YYYYMMDD",
        help="Replay an OLD report instead of the latest one (e.g. 20261130). "
             "Bypasses the already-processed check, skips PRISM, and runs the "
             "Apps Script 'replay' phase — no branch summary email is sent and "
             "the YTD IDSS / NAP IDSS columns are left untouched. Note it does "
             "overwrite CLEANED_RAW and OFFICIAL_BRANCH_MTD with the replayed "
             "month; the next scheduled run restores them. Combine with "
             "--dry-run to replay locally with no sheet writes at all.",
    )
    return parser.parse_args()


def main():
    args = parse_args()

    # Validate the replay date before anything touches Gmail or Sheets — a
    # malformed date would otherwise just silently match no email.
    if args.report_date:
        try:
            datetime.strptime(args.report_date, "%Y%m%d")
        except ValueError:
            logger.error(
                f"--report-date must be in YYYYMMDD form (got {args.report_date!r})."
            )
            sys.exit(2)

    if args.ingest:
        logger.info("Running ingestion-only mode...")
        files = download_latest_reports(report_date=args.report_date)
        logger.info(f"Downloaded: {files or 'no new files'}")
        return

    run_pipeline(
        use_ai_validation=args.ai,
        dry_run=args.dry_run,
        report_date=args.report_date,
    )


if __name__ == "__main__":
    try:
        main()
    except KeyboardInterrupt:
        logger.info("Pipeline interrupted by user.")
        sys.exit(0)
    except Exception as e:
        logger.exception(f"Pipeline failed with unexpected error: {e}")
        sys.exit(1)
