"""
integrations/apps_script.py
-----------------------------
CLOUD LAYER — Google Apps Script integration.

Sends an HTTP POST to the deployed Apps Script Web App to trigger downstream
Google Sheets processing after a new CSV has been uploaded to Drive.

The Web App's doPost() is split into two phases (see appscript.js), selected
via the ?phase= query param:
  "ingest"   — updateUnitColumnFromDatabase, queueDelistedAgents,
               appendUnknownAgentsToDatabase. Call this BEFORE PRISM
               enrichment — it builds the PENDING_PRISM_UPDATE queue PRISM
               reads from.
  "finalize" — freezeCurrentMonthValues, freezeMonthlyRecCount,
               buildBranchApeReconciliation, sendBranchSummaryEmail. Call
               this AFTER PRISM enrichment so these reflect fully-enriched
               Database 2026 data instead of running one cycle stale.
  (omitted)  — runs the full legacy chain in one shot (back-compat).
"""

import requests

from core.logger import get_logger

logger = get_logger(__name__)


def trigger_apps_script(webapp_url: str, phase: str = "", timeout: int = 30) -> bool:
    """
    Trigger the Google Apps Script Web App via HTTP POST.

    Args:
        webapp_url: The deployed Web App URL.
        phase:      "ingest", "finalize", or "" for the full legacy chain.
        timeout:    Request timeout in seconds.

    Returns:
        True if the trigger succeeded (HTTP 2xx), False otherwise.
    """
    try:
        params = {"phase": phase} if phase else None
        response = requests.post(webapp_url, params=params, timeout=timeout)
        response.raise_for_status()
        logger.info(
            f"Apps Script triggered successfully (phase={phase or 'full'}). "
            f"Response: {response.text[:200]}"
        )
        return True
    except requests.exceptions.HTTPError as e:
        logger.error(f"Apps Script HTTP error (phase={phase or 'full'}): {e}")
        return False
    except requests.exceptions.RequestException as e:
        logger.error(f"Apps Script request failed (phase={phase or 'full'}): {e}")
        return False
