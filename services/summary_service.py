"""
services/summary_service.py
----------------------------
DATA LAYER — Consolidated Unit Production Summary parser.

The "UnitProductionSummary_Consolidated_Agency" PDF (shipped in the Unit
Production Reports email) lists an authoritative per-branch subtotal on every
"<Branch Name> Total:" line. We parse those lines to get each branch's official
Month-To-Date APE, used as a validation baseline against the Database /
CLEANED_RAW figures in the BRANCH_APE_RECON sheet.

Column order on a "... Total:" line (after the branch label):
    Daily:  CC, APE, New
    MTD:    CC, APE (*), GrowthRate, New, Active      <- (*) the value we want
    YTD:    CC, APE, GrowthRate, New, Manpower, Active
So MTD APE is the 5th numeric token on the line (index 4).
"""

import os
import re

import pdfplumber

from core.logger import get_logger

logger = get_logger(__name__)

# Words that don't distinguish one branch from another.
_STOPWORDS = {
    "LAZURITE", "LIFE", "INS", "INC", "AGENCY", "BRANCH", "CO", "CORP",
    "LTD", "THE", "AND", "PRULIFE", "UK", "DIRECT", "INSURANCE",
}
_NUM        = re.compile(r"-?\d[\d,]*\.?\d*")
_TOTAL_LINE = re.compile(r"^(?P<label>.+?)\s+Total:\s+(?P<rest>.+)$")
_MTD_APE_INDEX = 4  # position of MTD APE among the numeric tokens

# Database 2026 BRANCH value -> distinctive keyword in the consolidated summary.
# The LKL area has exactly these four branches. "LKL" is the Lazurite Keystone
# Life head office, whose summary label is "LAZURITE KEYSTONE LIFE INS.INC" —
# so it maps to KEYSTONE (the branch name itself contains no such token).
LKL_BRANCH_KEYWORDS = {
    "REIGN":   "REIGN",
    "POLARIS": "POLARIS",
    "ESPERA":  "ESPERA",
    "LKL":     "KEYSTONE",
}


def _keyword(label: str) -> str:
    """A distinctive UPPERCASE token for a branch label (e.g. 'KEYSTONE')."""
    words = [w for w in re.split(r"[^A-Za-z0-9]+", label.upper()) if w]
    sig = [w for w in words if w not in _STOPWORDS]
    if not sig:
        return " ".join(words)
    return max(sig, key=len)


def find_consolidated_summary(directory: str) -> str | None:
    """Return the path to a '*consolidated*.pdf' anywhere under a directory, or None."""
    for root, _dirs, files in os.walk(directory):
        for f in files:
            if f.lower().endswith(".pdf") and "consolidated" in f.lower():
                return os.path.join(root, f)
    return None


def parse_branch_mtd(pdf_path: str) -> list[dict]:
    """
    Parse every branch "<label> Total:" line into
    [{'keyword','label','mtd_ape'}, ...]. Inter-branch region roll-ups
    (IB1/IB2/...) are skipped. Duplicate labels are ignored.
    """
    results, seen = [], set()
    with pdfplumber.open(pdf_path) as pdf:
        for page in pdf.pages:
            for line in (page.extract_text() or "").split("\n"):
                m = _TOTAL_LINE.match(line.strip())
                if not m:
                    continue
                label = m.group("label").strip()
                if re.fullmatch(r"IB\d+", label.upper()):   # region roll-up
                    continue
                if label.upper() in seen:
                    continue
                nums = _NUM.findall(m.group("rest"))
                if len(nums) <= _MTD_APE_INDEX:
                    continue
                try:
                    mtd_ape = float(nums[_MTD_APE_INDEX].replace(",", ""))
                except ValueError:
                    continue
                seen.add(label.upper())
                results.append({
                    "keyword": _keyword(label),
                    "label":   label,
                    "mtd_ape": mtd_ape,
                })
    logger.info(f"Parsed {len(results)} branch total(s) from {os.path.basename(pdf_path)}")
    return results


def official_by_db_branch(official: list[dict], aliases: dict = None) -> dict:
    """
    Map each Database 2026 BRANCH value to its official MTD APE, using the
    keyword alias table. Returns {DB_BRANCH: {'label', 'mtd_ape'}} for the
    branches whose keyword was found in the parsed summary.
    """
    aliases = aliases or LKL_BRANCH_KEYWORDS
    by_kw = {o["keyword"]: o for o in official}
    out = {}
    for db_branch, keyword in aliases.items():
        hit = by_kw.get(keyword)
        if hit:
            out[db_branch] = {"label": hit["label"], "mtd_ape": hit["mtd_ape"]}
    return out
