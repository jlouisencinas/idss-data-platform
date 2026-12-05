"""
scripts/test_report_date.py
----------------------------
Offline test for the --report-date replay selection.

Does NOT touch Gmail, Drive, Sheets, PRISM or the network. It stubs the
Gmail service and asserts the one thing a replay must never get wrong:
asking for an old report date returns THAT report or nothing at all —
never a silent fall back to the newest report.

Run:
  py scripts/test_report_date.py
"""

import ast
import sys
from pathlib import Path

# Windows consoles default to cp1252, and the box-drawing / check characters
# below would otherwise raise UnicodeEncodeError before a single result prints.
try:
    sys.stdout.reconfigure(encoding="utf-8")
except Exception:  # pragma: no cover - older/!reconfigurable streams
    pass

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from connectors.gmail_connector import BRANCH_REGEX, fetch_latest_messages

# Four branches per report date, three report dates — the real shape of the
# inbox when you want to replay the oldest of them.
INBOX = [
    ("m1",  "Branch Production Reports as of 20261204 (L.KEYSTONE)"),
    ("m2",  "Branch Production Reports as of 20261204 (REIGN)"),
    ("m3",  "Branch Production Reports as of 20261204 (L.PRIME)"),
    ("m4",  "Branch Production Reports as of 20261204 (L.SUMMIT)"),
    ("m5",  "Branch Production Reports as of 20261202 (L.KEYSTONE)"),
    ("m6",  "Branch Production Reports as of 20261202 (REIGN)"),
    ("m7",  "Branch Production Reports as of 20261130 (L.KEYSTONE)"),
    ("m8",  "Branch Production Reports as of 20261130 (REIGN)"),
    ("m9",  "Branch Production Reports as of 20261130 (L.PRIME)"),
    ("m10", "Branch Production Reports as of 20261130 (L.SUMMIT)"),
    # Must be ignored — right prefix, no parseable report date.
    ("m11", "Branch Production Reports summary"),
]


class _FakeGmail:
    """Minimal stand-in for the googleapiclient Gmail service."""

    def __init__(self, inbox):
        self.inbox = inbox
        self.queries = []

    # service.users().messages().list(...).execute()
    def users(self):
        return self

    def messages(self):
        return self

    def list(self, userId=None, q=None, maxResults=None):
        self.queries.append(q)
        # Emulate Gmail's own subject matching well enough to prove the
        # exact-subject query actually narrows the result set server-side.
        if 'as of ' in q:
            needle = q.split('as of ')[1].strip('"')
            hits = [(i, s) for i, s in self.inbox if needle in s]
        else:
            hits = list(self.inbox)
        return _Exec({"messages": [{"id": i} for i, _ in hits]})

    def get(self, userId=None, id=None, format=None, metadataHeaders=None):
        subject = dict(self.inbox)[id]
        return _Exec({"payload": {"headers": [{"name": "Subject", "value": subject}]}})

    def attachments(self):
        raise AssertionError("test must not download attachments")


class _Exec:
    def __init__(self, payload):
        self._payload = payload

    def execute(self):
        return self._payload


def _fetch(report_date=None):
    svc = _FakeGmail(INBOX)
    ids, date = fetch_latest_messages(
        svc, BRANCH_REGEX, "Branch Production Reports",
        max_messages=30, report_date=report_date,
    )
    return ids, date, svc.queries


def run():
    results = []

    def check(label, condition, detail=""):
        results.append(condition)
        print(f"   {'✓' if condition else '✗'} {label}")
        if not condition and detail:
            print(f"       {detail}")

    print("── 1. No report_date — newest report still wins (unchanged) ──")
    ids, date, queries = _fetch()
    check("picks 20261204", date == "20261204", f"got {date}")
    check("returns its 4 branch messages", sorted(ids) == ["m1", "m2", "m3", "m4"], f"got {sorted(ids)}")
    check("uses the broad subject query", queries == ["subject:Branch Production Reports"], f"got {queries}")

    print("\n── 2. report_date=20261130 — replays THAT date, not the newest ──")
    ids, date, queries = _fetch("20261130")
    check("returns 20261130", date == "20261130", f"got {date}")
    check(
        "returns only its 4 messages",
        sorted(ids) == ["m10", "m7", "m8", "m9"],
        f"got {sorted(ids)}",
    )
    check("never returns a 20261204 message", not ({"m1", "m2", "m3", "m4"} & set(ids)))
    check(
        "pushes the date into the Gmail query",
        queries == ['subject:"Branch Production Reports as of 20261130"'],
        f"got {queries}",
    )

    print("\n── 3. report_date=20261202 — partial set (2 of 4) returned as-is ──")
    ids, date, _ = _fetch("20261202")
    check("returns 20261202", date == "20261202", f"got {date}")
    check("returns both messages", sorted(ids) == ["m5", "m6"], f"got {sorted(ids)}")

    print("\n── 4. Missing date — returns NOTHING, no fall back to newest ──")
    for missing in ("20261101", "20991231", "20260101"):
        ids, date, _ = _fetch(missing)
        check(f"{missing} -> ([], None)", (ids, date) == ([], None), f"got {(ids, date)}")

    print("\n── 5. Unparseable subjects are ignored ──")
    ids, _, _ = _fetch()
    check("m11 excluded", "m11" not in ids, f"got {ids}")

    print()
    print("-- 6. report_date parameter is never shadowed by a local --")
    # Both call sites originally had their OWN local named report_date (the
    # per-message subject date in fetch_latest_messages, the per-PDF parsed
    # date in run_pipeline). Either one rebinds the parameter and the replay
    # checks silently read the wrong value -- in run_pipeline's case that made
    # `if report_date` true on EVERY run, which would have aborted normal
    # production runs with "Replay aborted". Guard the whole class of bug.
    for relpath, funcname in (
        ("connectors/gmail_connector.py", "fetch_latest_messages"),
        ("pipelines/idss_pipeline.py", "run_pipeline"),
        ("services/ingestion_service.py", "download_latest_reports"),
    ):
        src = (Path(__file__).resolve().parent.parent / relpath).read_text(encoding="utf-8")
        fn = next(
            (n for n in ast.walk(ast.parse(src))
             if isinstance(n, ast.FunctionDef) and n.name == funcname),
            None,
        )
        if fn is None:
            check(f"{funcname} found in {relpath}", False, "function not found")
            continue

        params = {a.arg for a in fn.args.args} | {a.arg for a in fn.args.kwonlyargs}
        check(f"{funcname} takes report_date", "report_date" in params)

        rebinds = []
        for n in ast.walk(fn):
            if isinstance(n, ast.Assign):
                targets = n.targets
            elif isinstance(n, (ast.AugAssign, ast.AnnAssign, ast.NamedExpr)):
                targets = [n.target]
            else:
                continue
            for tgt in targets:
                if isinstance(tgt, ast.Name) and tgt.id == "report_date":
                    rebinds.append(n.lineno)
        check(
            f"{funcname} never reassigns report_date",
            not rebinds,
            f"reassigned at line(s) {sorted(rebinds)}",
        )

    print()
    print("=" * 56)
    ok = all(results)
    print(f"{len(results)} checks — {'ALL PASS ✅' if ok else 'FAILURES ✗'}")
    print("=" * 56)
    return ok


if __name__ == "__main__":
    sys.exit(0 if run() else 1)
