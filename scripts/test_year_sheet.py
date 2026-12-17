"""
scripts/test_year_sheet.py
---------------------------
Offline test for per-year Database tab resolution.

The rule this protects: the destination tab comes from the REPORT's own
date, never from the clock. The December 31 report does not arrive until
early January, so a run on 2027-01-02 must still write to Database 2026.
Keying off datetime.now() anywhere on that path files a whole month of
production under the wrong year.

Does NOT touch Gmail, Drive, Sheets, PRISM or the network.

Run:
  py scripts/test_year_sheet.py
"""

import ast
import inspect
import sys
from pathlib import Path

try:
    sys.stdout.reconfigure(encoding="utf-8")
except Exception:  # pragma: no cover
    pass

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))

from core import config
from connectors import sheets_connector
from integrations import apps_script


def run():
    results = []

    def check(label, condition, detail=""):
        results.append(condition)
        print(f"   {'✓' if condition else '✗'} {label}")
        if not condition and detail:
            print(f"       {detail}")

    print("── 1. db_sheet_name reads the year off a report date ──")
    cases = [
        (2027, "Database 2027"),
        ("2027", "Database 2027"),
        ("20271130", "Database 2027"),
        ("20261231", "Database 2026"),
        ("20270101", "Database 2027"),
    ]
    for value, expected in cases:
        got = config.db_sheet_name(value)
        check(f"{value!r} -> {expected}", got == expected, f"got {got!r}")

    for bad in ["unknown", "November_30,_2026", "", "26"]:
        try:
            config.db_sheet_name(bad)
            check(f"{bad!r} is rejected", False, "no ValueError raised")
        except ValueError:
            check(f"{bad!r} is rejected", True)

    print("\n── 2. The December-in-January rule ──")
    # The whole point: a report dated 2026-12-31 belongs to Database 2026 no
    # matter when it is processed. This must not consult today's date at all.
    check("20261231 stays in Database 2026",
          config.db_sheet_name("20261231") == "Database 2026",
          f"got {config.db_sheet_name('20261231')}")
    src = inspect.getsource(config.db_sheet_name)
    check("db_sheet_name never calls now()/today()",
          not any(t in src for t in ("now()", "today()", "utcnow")),
          "the helper reads the clock")

    print("\n── 3. run_pipeline derives the tab from the parsed report date ──")
    pipeline_src = (ROOT / "pipelines" / "idss_pipeline.py").read_text(encoding="utf-8")
    tree = ast.parse(pipeline_src)
    fn = next((n for n in ast.walk(tree)
               if isinstance(n, ast.FunctionDef) and n.name == "run_pipeline"), None)
    check("run_pipeline found", fn is not None)

    if fn:
        # db_sheet must be assigned from db_sheet_name(clean_date) — the parsed
        # PDF date — and from nothing else.
        sources = []
        for n in ast.walk(fn):
            if isinstance(n, ast.Assign):
                for tgt in n.targets:
                    if isinstance(tgt, ast.Name) and tgt.id == "db_sheet":
                        sources.append(ast.unparse(n.value))
        check("db_sheet assigned exactly once", len(sources) == 1, f"got {sources}")
        check("assigned from db_sheet_name(clean_date)",
              sources and "db_sheet_name" in sources[0] and "clean_date" in sources[0],
              f"got {sources}")
        check("not derived from the clock",
              all("now(" not in s and "today(" not in s for s in sources),
              f"got {sources}")

        # Nothing may rebind it afterwards — the shadowing class of bug that
        # bit report_date twice on this codebase.
        rebinds = []
        for n in ast.walk(fn):
            if isinstance(n, (ast.AugAssign, ast.AnnAssign, ast.NamedExpr)):
                tgt = n.target
                if isinstance(tgt, ast.Name) and tgt.id in ("db_sheet", "report_year"):
                    rebinds.append(n.lineno)
        check("db_sheet / report_year never augmented or walrus-bound",
              not rebinds, f"at line(s) {rebinds}")

    print("\n── 4. No hardcoded tab left on the write path ──")
    for rel in ["connectors/sheets_connector.py", "services/prism_service.py",
                "pipelines/idss_pipeline.py", "integrations/apps_script.py"]:
        text = (ROOT / rel).read_text(encoding="utf-8")
        code = "\n".join(
            l for l in text.splitlines()
            if not l.lstrip().startswith("#")
        )
        check(f"{rel} has no 'Database 2026' literal in code",
              "Database 2026" not in code,
              "still hardcoded")

    print("\n── 5. The PRISM writers accept the tab ──")
    for fname, func in (("find_agent_row", sheets_connector.find_agent_row),
                        ("update_agent_prism_data", sheets_connector.update_agent_prism_data)):
        params = inspect.signature(func).parameters
        check(f"{fname} takes db_sheet", "db_sheet" in params,
              f"got {list(params)}")

    # A row number only means anything together with the tab it came from, so
    # every call on the enrichment path has to name the tab explicitly.
    prism_tree = ast.parse((ROOT / "services" / "prism_service.py").read_text(encoding="utf-8"))
    bare = []
    for n in ast.walk(prism_tree):
        if (isinstance(n, ast.Call) and isinstance(n.func, ast.Name)
                and n.func.id in ("find_agent_row", "update_agent_prism_data")):
            if not any(kw.arg == "db_sheet" for kw in n.keywords):
                bare.append(f"{n.func.id} @ line {n.lineno}")
    check("every find_agent_row / update_agent_prism_data call names db_sheet",
          not bare,
          f"these would hit the default tab: {bare}")

    print("\n── 6. trigger_apps_script puts the year on the URL ──")
    sent = {}

    class _Resp:
        text = "ok"
        def raise_for_status(self): pass

    real_post = apps_script.requests.post
    apps_script.requests.post = lambda url, timeout=None: (
        sent.__setitem__("url", url) or _Resp()
    )
    try:
        apps_script.trigger_apps_script("https://script.example/exec", year="2027")
        check("year appended", sent.get("url") == "https://script.example/exec?year=2027",
              f"got {sent.get('url')}")

        apps_script.trigger_apps_script("https://script.example/exec",
                                        phase="replay", year="2026")
        check("phase and year both appended",
              sent.get("url") == "https://script.example/exec?phase=replay&year=2026",
              f"got {sent.get('url')}")

        apps_script.trigger_apps_script("https://script.example/exec")
        check("neither given -> bare URL (unchanged behaviour)",
              sent.get("url") == "https://script.example/exec",
              f"got {sent.get('url')}")
    finally:
        apps_script.requests.post = real_post

    print("\n── 7. Apps Script resolves the tab per report ──")
    js = (ROOT / "appscript.js").read_text(encoding="utf-8")
    js_code = "\n".join(l for l in js.splitlines()
                        if not l.lstrip().startswith(("//", "*", "/*")))
    check("no getSheetByName(\"Database 2026\")",
          'getSheetByName("Database 2026")' not in js_code, "still hardcoded")
    check("no 'Database 2026' literal at all", "Database 2026" not in js_code,
          "still hardcoded")
    check("doPost reads ?year", "e.parameter.year" in js_code, "not read")
    check("the request's year wins over CLEANED_RAW!O1",
          "if (REQUESTED_DB_YEAR_) return REQUESTED_DB_YEAR_;" in js_code,
          "getDbYear_ does not prefer the request parameter")
    check("both chains gate on the tab existing",
          js_code.count("assertDbSheet_();") == 2,
          f"found {js_code.count('assertDbSheet_();')} call(s), expected 2")
    check("a missing tab throws rather than falling back",
          "Nothing has been written." in js,
          "assertDbSheet_ does not hard-stop")

    # With no ?year= the tab is resolved from CLEANED_RAW!O1, so it must be
    # looked up BEFORE updateUnitColumnFromDatabase() wipes that sheet.
    # Clearing first breaks every run that does not send the parameter —
    # manual editor runs, and any pipeline older than it.
    lookup = js.find("const dbSheet = getDbSheet_(ss);")
    clear = js.find("rawSheet.clearContents();")
    check("the tab is resolved before CLEANED_RAW is cleared",
          lookup != -1 and clear != -1 and lookup < clear,
          f"lookup at offset {lookup}, clearContents at {clear}")

    print()
    print("=" * 56)
    ok = all(results)
    print(f"{len(results)} checks — {'ALL PASS ✅' if ok else 'FAILURES ✗'}")
    print("=" * 56)
    return ok


if __name__ == "__main__":
    sys.exit(0 if run() else 1)
