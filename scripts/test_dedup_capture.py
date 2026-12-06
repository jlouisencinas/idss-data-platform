"""
scripts/test_dedup_capture.py
------------------------------
Offline test for duplicate-capture selection in services/transform_service.py.

The same agent is routinely captured twice from one PDF — once by the
pdfplumber table extractor, once by the orphan-row fallback. Exactly one
capture must win, and it must be the one that actually carries the agent's
production. Two failure modes are guarded here:

  * UNDER-counting — ranking captures by AGENT NAME length first. pdfplumber
    sometimes splits a surname into its own column, shortening the orphan
    capture's parsed name even though that capture holds the real figures.
    REIGN agent 70170281 lost 30,907.08 of MTD APE to this on the 2026-11-30
    report, which put the branch 30,907.08 under its official MTD.
  * DOUBLE counting — summing the captures instead of picking one
    (the PACAMALAN 36,000 -> 72,000 case).

Does NOT touch Gmail, Drive, Sheets, PRISM or the network.

Run:
  py scripts/test_dedup_capture.py
"""

import ast
import inspect
import sys
from pathlib import Path

try:
    sys.stdout.reconfigure(encoding="utf-8")
except Exception:  # pragma: no cover
    pass

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

import pandas as pd

from services import transform_service as ts
from services.transform_service import (
    REPORT_COLUMNS,
    build_dataframe,
    finalize_consolidated,
)

DATE = "November 30, 2026"

# The real pair of captures for REIGN agent 70170281, as extract_raw_rows()
# returns them: the table capture parses the full 29-character name but zero
# MTD, the orphan capture splits "MENDEZ" into its own column (22-character
# name) and carries the 30,907.08 the branch total depends on.
SERATO_TABLE = [
    None, "70170281 SERATO, DULCE KHRISTAL MENDEZ",
    "0.0", "0.00", "0.0", "0.00", "4,431.82", "0.00", "4,431.82", "1.0", "1.0",
]
SERATO_ORPHAN = [
    "70170281", "SERATO, DULCE KHRISTAL", "MENDEZ",
    "0.0", "0.00", "1.0", "30,907.08", "202,742.28", "0.00", "202,742.28", "6.0", "6.0",
]


def _row(code, name, cc, ape, mtd_cc, mtd_ape, ytd, lapses, nap, ytd_cc, net_cc):
    """A table-extractor style capture: code and name merged in column 1."""
    return [None, f"{code} {name}", str(cc), str(ape), str(mtd_cc), str(mtd_ape),
            str(ytd), str(lapses), str(nap), str(ytd_cc), str(net_cc)]


def _one(df, code):
    sub = df[df["AGENT CODE"] == code]
    return sub.iloc[0] if len(sub) == 1 else None


def run():
    results = []

    def check(label, condition, detail=""):
        results.append(condition)
        print(f"   {'✓' if condition else '✗'} {label}")
        if not condition and detail:
            print(f"       {detail}")

    print("── 1. Split surname — the richest capture's figures must survive ──")
    df = build_dataframe([SERATO_TABLE], [SERATO_ORPHAN], DATE)
    check("collapses to exactly one row", len(df) == 1, f"got {len(df)} rows")
    r = _one(df, "70170281")
    check("keeps MTD APE 30,907.08 (not 0.00)",
          r is not None and abs(r["MTD APE"] - 30907.08) < 0.005,
          f"got {None if r is None else r['MTD APE']}")
    check("keeps YTD APE 202,742.28 (not 4,431.82)",
          r is not None and abs(r["YTD APE"] - 202742.28) < 0.005,
          f"got {None if r is None else r['YTD APE']}")
    check("keeps MTD CC 1.0",
          r is not None and abs(r["MTD CC"] - 1.0) < 0.005,
          f"got {None if r is None else r['MTD CC']}")
    check("recovers the FULL name from the other capture",
          r is not None and r["AGENT NAME"] == "SERATO, DULCE KHRISTAL MENDEZ",
          f"got {None if r is None else r['AGENT NAME']!r}")
    check("figures never summed across captures",
          r is not None and abs(r["YTD APE"] - (202742.28 + 4431.82)) > 0.005,
          "YTD APE equals the sum of both captures")

    print("\n── 2. Duplicate capture — still never summed (PACAMALAN) ──")
    a = _row("70100001", "PACAMALAN, JUAN DELA CRUZ", 1.0, 36000.00, 1.0, 36000.00, 36000.00, 0.00, 36000.00, 1.0, 1.0)
    b = _row("70100001", "PACAMALAN, JUAN DELA CRUZ", 1.0, 36000.00, 1.0, 36000.00, 36000.00, 0.00, 36000.00, 1.0, 2.0)
    df = build_dataframe([a, b], [], DATE)
    r = _one(df, "70100001")
    check("collapses to one row", len(df) == 1, f"got {len(df)} rows")
    check("MTD APE stays 36,000.00 (not 72,000.00)",
          r is not None and abs(r["MTD APE"] - 36000.00) < 0.005,
          f"got {None if r is None else r['MTD APE']}")

    print("\n── 3. Equal richness — the longer name still breaks the tie ──")
    short = _row("70100002", "REYES, MARIA", 1.0, 50000.00, 1.0, 50000.00, 50000.00, 0.00, 50000.00, 1.0, 1.0)
    long_ = _row("70100002", "REYES, MARIA CLARA SANTOS", 1.0, 50000.00, 1.0, 50000.00, 50000.00, 0.00, 50000.00, 1.0, 2.0)
    df = build_dataframe([short, long_], [], DATE)
    r = _one(df, "70100002")
    check("keeps the longest name", r is not None and r["AGENT NAME"] == "REYES, MARIA CLARA SANTOS",
          f"got {None if r is None else r['AGENT NAME']!r}")
    check("takes that capture's numerics (NET CC 2.0)",
          r is not None and abs(r["NET CC"] - 2.0) < 0.005,
          f"got {None if r is None else r['NET CC']}")

    print("\n── 4. Richness beats name length even when the names tie in length ──")
    # Same length, different content: richness alone must decide the figures.
    rich = _row("70100003", "SANTOS, ANA B", 1.0, 10000.00, 1.0, 10000.00, 10000.00, 0.00, 10000.00, 1.0, 1.0)
    poor = _row("70100003", "SANTOS, ANA C", 0.0, 0.00, 0.0, 0.00, 0.00, 0.00, 0.00, 0.0, 0.0)
    df = build_dataframe([poor, rich], [], DATE)
    r = _one(df, "70100003")
    check("keeps MTD APE 10,000.00", r is not None and abs(r["MTD APE"] - 10000.00) < 0.005,
          f"got {None if r is None else r['MTD APE']}")

    print("\n── 5. Delisted (*) marker survives the new selection ──")
    tbl = _row("70100004", "DOE, JANE SMITH*", 0.0, 0.00, 0.0, 0.00, 1000.00, 0.00, 1000.00, 1.0, 1.0)
    orp = ["70100004", "DOE, JANE", "SMITH",
           "0.0", "0.00", "2.0", "77,000.00", "88,000.00", "0.00", "88,000.00", "3.0", "3.0"]
    df = build_dataframe([tbl], [orp], DATE)
    r = _one(df, "70100004")
    check("keeps the 77,000.00 capture",
          r is not None and abs(r["MTD APE"] - 77000.00) < 0.005,
          f"got {None if r is None else r['MTD APE']}")
    check("re-applies the * marker",
          r is not None and str(r["AGENT NAME"]).endswith("*"),
          f"got {None if r is None else r['AGENT NAME']!r}")

    print("\n── 6. finalize_consolidated — same rule across branch files ──")
    f1 = build_dataframe([SERATO_TABLE], [], DATE)                 # branch A: zeros
    f2 = build_dataframe([], [SERATO_ORPHAN], DATE)                # branch B: real figures
    out = finalize_consolidated(pd.concat([f1, f2], ignore_index=True))
    r = _one(out, "70170281")
    check("one row per agent per date", len(out[out["AGENT CODE"] == "70170281"]) == 1,
          f"got {len(out[out['AGENT CODE'] == '70170281'])} rows")
    check("keeps MTD APE 30,907.08 across files",
          r is not None and abs(r["MTD APE"] - 30907.08) < 0.005,
          f"got {None if r is None else r['MTD APE']}")
    check("keeps the full name across files",
          r is not None and r["AGENT NAME"] == "SERATO, DULCE KHRISTAL MENDEZ",
          f"got {None if r is None else r['AGENT NAME']!r}")
    check("does not sum across files",
          r is not None and abs(r["YTD APE"] - (202742.28 + 4431.82)) > 0.005,
          "YTD APE equals the sum of both files")

    print("\n── 7. Shape of build_dataframe output is unchanged ──")
    df = build_dataframe([SERATO_TABLE], [SERATO_ORPHAN], DATE)
    check("columns are REPORT_COLUMNS + REPORT_DATE",
          list(df.columns) == REPORT_COLUMNS + ["REPORT_DATE"],
          f"got {list(df.columns)}")
    check("UNIT defaults to UNKNOWN", (df["UNIT"] == "UNKNOWN").all(),
          f"got {df['UNIT'].unique().tolist()}")

    print("\n── 8. Static guard — richness must outrank name length ──")
    src = inspect.getsource(ts._pick_richest_capture)
    tree = ast.parse(src)
    orders = []
    for node in ast.walk(tree):
        if (isinstance(node, ast.Call)
                and isinstance(node.func, ast.Attribute)
                and node.func.attr == "sort_values"):
            for arg in list(node.args) + [kw.value for kw in node.keywords]:
                if isinstance(arg, ast.List):
                    keys = [e.value for e in arg.elts
                            if isinstance(e, ast.Constant) and isinstance(e.value, str)]
                    if "_num_score" in keys and "_name_len" in keys:
                        orders.append(keys)
    check("a sort ranks _num_score before _name_len", bool(orders), "no such sort_values found")
    check("no sort ranks _name_len before _num_score",
          all(k.index("_num_score") < k.index("_name_len") for k in orders),
          f"got {orders}")

    module_src = Path(ts.__file__).read_text(encoding="utf-8")
    check('module contains no ["_name_len", "_num_score"] sort',
          '["_name_len", "_num_score"]' not in module_src,
          "the reverted ordering is back in transform_service.py")

    print()
    print("=" * 56)
    ok = all(results)
    print(f"{len(results)} checks — {'ALL PASS ✅' if ok else 'FAILURES ✗'}")
    print("=" * 56)
    return ok


if __name__ == "__main__":
    sys.exit(0 if run() else 1)
