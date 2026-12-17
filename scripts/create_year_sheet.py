"""
scripts/create_year_sheet.py
-----------------------------
Create next year's "Database <YEAR>" tab from the current one.

The tab is DUPLICATED rather than built from scratch, so every formula,
number format, column width and conditional format carries over exactly.
Only the figures are reset:

  zeroed     <MON> CC / <MON> APE / <MON> REC for all 12 months,
             plus YTD IDSS and NAP IDSS (static values, not formulas)
  kept       NO, BRANCH, BM NAME, UM NAME, RECRUITER CODE / NAME,
             AGENT CODE / NAME, FIRST NAME BASIS, DATE APPOINTED,
             BIRTHDATE, AGENT TYPE
  untouched  TOTAL CC / TOTAL APE / TOTAL RECRUITS and IS_ROOKIE, which
             are formulas and recompute themselves (the TOTAL columns
             sum the month columns, so they land on 0)

Columns are resolved BY HEADER NAME, never by letter, so a reordered or
inserted column cannot silently zero the wrong thing.

Two-phase, like the rest of this repo's consequential scripts: the default
run only prints what it would do. Nothing is written without --commit.

Run:
  py scripts/create_year_sheet.py --year 2027              # plan only
  py scripts/create_year_sheet.py --year 2027 --commit     # apply
"""

import argparse
import sys
from pathlib import Path

try:
    sys.stdout.reconfigure(encoding="utf-8")
except Exception:  # pragma: no cover
    pass

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from core import config
from core.logger import get_logger
from connectors.sheets_connector import _get_sheets_service

logger = get_logger(__name__)

MONTHS = ["JAN", "FEB", "MAR", "APR", "MAY", "JUN",
          "JUL", "AUG", "SEP", "OCT", "NOV", "DEC"]

# Every column whose value must start the new year at zero. The month
# columns are per-month and the two IDSS columns are single static values
# (verified: TOTAL CC/APE/RECRUITS and IS_ROOKIE are formulas, these are not).
ZERO_HEADERS = [f"{m} {kind}" for m in MONTHS for kind in ("CC", "APE", "REC")]
ZERO_HEADERS += ["YTD IDSS", "NAP IDSS"]

# Columns that must survive the copy untouched. Checked, not assumed: if one
# of these is missing from the source the script refuses to run, because that
# means the layout moved and the zeroing targets can no longer be trusted.
KEEP_HEADERS = [
    "NO", "BRANCH", "BM NAME", "UM NAME", "RECRUITER CODE", "RECRUITER NAME",
    "AGENT CODE", "AGENT NAME", "FIRST NAME BASIS", "DATE APPOINTED",
    "BIRTHDATE", "AGENT TYPE",
]


def a1_col(idx0: int) -> str:
    """0-based column index -> A1 letters (0 -> A, 26 -> AA)."""
    letters = ""
    n = idx0 + 1
    while n:
        n, rem = divmod(n - 1, 26)
        letters = chr(65 + rem) + letters
    return letters


def contiguous_blocks(indices: list) -> list:
    """[11,12,13,50,51] -> [(11,13), (50,51)] so we write few, wide ranges."""
    blocks = []
    for i in sorted(indices):
        if blocks and i == blocks[-1][1] + 1:
            blocks[-1][1] = i
        else:
            blocks.append([i, i])
    return [tuple(b) for b in blocks]


def main() -> int:
    ap = argparse.ArgumentParser(description="Create next year's Database tab.")
    ap.add_argument("--year", type=int, required=True,
                    help="Year to create, e.g. 2027.")
    ap.add_argument("--source-year", type=int, default=None,
                    help="Year to copy from (default: --year minus 1).")
    ap.add_argument("--commit", action="store_true",
                    help="Actually create the tab. Without this, only prints the plan.")
    args = ap.parse_args()

    source_year = args.source_year if args.source_year is not None else args.year - 1
    if source_year == args.year:
        logger.error("--source-year must differ from --year.")
        return 2

    target_title = f"Database {args.year}"
    source_title = f"Database {source_year}"

    if not config.SPREADSHEET_ID:
        logger.error("SPREADSHEET_ID is not configured.")
        return 2

    svc = _get_sheets_service()
    meta = svc.spreadsheets().get(spreadsheetId=config.SPREADSHEET_ID).execute()
    tabs = {s["properties"]["title"]: s["properties"] for s in meta["sheets"]}

    print(f"Spreadsheet : {meta['properties']['title']}")
    print(f"Source tab  : {source_title}")
    print(f"New tab     : {target_title}")
    print()

    if source_title not in tabs:
        logger.error(f"Source tab {source_title!r} not found. Tabs: {sorted(tabs)}")
        return 1
    if target_title in tabs:
        logger.error(
            f"{target_title!r} already exists — refusing to touch it. "
            "Delete or rename it first if you really mean to rebuild it."
        )
        return 1

    src = tabs[source_title]

    # ── Resolve the layout from the SOURCE headers ────────────────────────────
    header_row = svc.spreadsheets().values().get(
        spreadsheetId=config.SPREADSHEET_ID,
        range=f"{source_title}!1:1",
    ).execute().get("values", [[]])[0]
    headers = [str(h).strip() for h in header_row]
    index_of = {h: i for i, h in enumerate(headers)}

    missing_keep = [h for h in KEEP_HEADERS if h not in index_of]
    missing_zero = [h for h in ZERO_HEADERS if h not in index_of]
    if missing_keep or missing_zero:
        logger.error(
            "Source layout does not match what this script expects — aborting "
            "rather than guessing which columns to zero.\n"
            f"  missing carry-over column(s): {missing_keep}\n"
            f"  missing figure column(s)    : {missing_zero}"
        )
        return 1

    # Last row that actually holds an agent, so we never write past the data.
    codes = svc.spreadsheets().values().get(
        spreadsheetId=config.SPREADSHEET_ID,
        range=f"{source_title}!{a1_col(index_of['AGENT CODE'])}2:"
              f"{a1_col(index_of['AGENT CODE'])}",
    ).execute().get("values", [])
    # The API trims trailing empty rows, so the returned length IS the data
    # extent. Count the filled codes separately: if the two disagree there are
    # interior blank rows, and sizing the wipe by the count alone would stop
    # short and leave stale figures sitting below the last zeroed row.
    last_row = len(codes) + 1
    agent_rows = last_row - 1
    filled = sum(1 for r in codes if r and str(r[0]).strip())
    if filled != agent_rows:
        logger.warning(
            f"{agent_rows - filled} row(s) in the agent range carry no AGENT CODE. "
            f"Zeroing the full extent (rows 2–{last_row}) regardless, so nothing "
            "stale is left behind."
        )

    zero_idx = [index_of[h] for h in ZERO_HEADERS]
    blocks = contiguous_blocks(zero_idx)

    print(f"Agents to carry over : {filled} (rows 2–{last_row})")
    print(f"Figure columns zeroed: {len(zero_idx)}")
    for a, b in blocks:
        span = f"{a1_col(a)}:{a1_col(b)}"
        names = headers[a] if a == b else f"{headers[a]} … {headers[b]}"
        print(f"   {span:<10} {names}")

    formula_cols = [h for h in headers
                    if h and h not in ZERO_HEADERS and h not in KEEP_HEADERS]
    print(f"\nLeft alone (formulas / other): {', '.join(formula_cols) or 'none'}")

    if not args.commit:
        print("\nPLAN ONLY — nothing written. Re-run with --commit to apply.")
        return 0

    # ── 1. Duplicate the tab ─────────────────────────────────────────────────
    resp = svc.spreadsheets().batchUpdate(
        spreadsheetId=config.SPREADSHEET_ID,
        body={"requests": [{
            "duplicateSheet": {
                "sourceSheetId": src["sheetId"],
                "insertSheetIndex": src.get("index", 0) + 1,
                "newSheetName": target_title,
            }
        }]},
    ).execute()
    new_id = resp["replies"][0]["duplicateSheet"]["properties"]["sheetId"]
    logger.info(f"Created {target_title!r} (sheetId={new_id}) from {source_title!r}.")

    # ── 2. Zero the figures ──────────────────────────────────────────────────
    data = []
    for a, b in blocks:
        width = b - a + 1
        data.append({
            "range": f"{target_title}!{a1_col(a)}2:{a1_col(b)}{last_row}",
            "values": [[0] * width for _ in range(agent_rows)],
        })

    svc.spreadsheets().values().batchUpdate(
        spreadsheetId=config.SPREADSHEET_ID,
        body={"valueInputOption": "USER_ENTERED", "data": data},
    ).execute()
    logger.info(
        f"Zeroed {len(zero_idx)} figure column(s) across {agent_rows} agent row(s)."
    )

    print(f"\n{target_title} is ready.")
    print("Identity, hierarchy and AGENT TYPE carried over; all figures at 0.")
    return 0


if __name__ == "__main__":
    sys.exit(main())
