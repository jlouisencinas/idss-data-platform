"""
integrations/apps_script.py
-----------------------------
CLOUD LAYER — Google Apps Script integration.

Sends an HTTP POST to the deployed Apps Script Web App
to trigger downstream Google Sheets processing
after a new CSV has been uploaded to Drive.
"""

import requests

from core.logger import get_logger

logger = get_logger(__name__)


def trigger_apps_script(
    webapp_url: str,
    timeout: int = 30,
    phase: str | None = None,
    year: str | None = None,
) -> bool:
    """
    Trigger the Google Apps Script Web App via HTTP POST.

    Args:
        webapp_url: The deployed Web App URL.
        timeout:    Request timeout in seconds.
        phase:      Optional phase to run instead of the full chain. Passed as
                    ?phase=<phase> and read by doPost() in appscript.js.
                    "replay" runs the replay-safe subset (no summary email, no
                    YTD/NAP write, no delisted/unknown-agent queueing). Omit
                    for the normal full run.

    Returns:
        True if the trigger succeeded (HTTP 2xx), False otherwise.
    """
    # The Apps Script resolves its Database tab from ?year, because it clears
    # CLEANED_RAW before repopulating it and so cannot read the report date
    # out of the sheet at the moment it needs the tab.
    params = []
    if phase:
        params.append(f"phase={phase}")
    if year:
        params.append(f"year={year}")

    url = webapp_url
    if params:
        sep = "&" if "?" in webapp_url else "?"
        url = f"{webapp_url}{sep}{'&'.join(params)}"
        logger.info(
            "Triggering Apps Script"
            + (f" phase '{phase}'" if phase else "")
            + (f" for Database {year}" if year else "")
            + "..."
        )

    try:
        response = requests.post(url, timeout=timeout)
        response.raise_for_status()
        logger.info(f"Apps Script triggered successfully. Response: {response.text[:200]}")
        return True
    except requests.exceptions.HTTPError as e:
        logger.error(f"Apps Script HTTP error: {e}")
        return False
    except requests.exceptions.RequestException as e:
        logger.error(f"Apps Script request failed: {e}")
        return False
