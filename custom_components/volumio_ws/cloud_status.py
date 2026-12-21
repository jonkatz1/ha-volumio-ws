"""Read-only LitGUI cloud status of a player, for the panel's Settings card.

The LitGUI plugin on each player answers GET http://<host>:7777/api/cloud
with its tunnel service's status snapshot (state, detail, deviceId, name,
origin) plus `apiBase` (root's api-base file, an https origin or null).
None of it is secret: deviceId is the public device UUID, origin/apiBase
are the account site's origins. Pairing stays on the player's own page;
nothing here writes to the player.

The panel cannot fetch the player itself (HA over https, the player over
plain http, no CORS), so the integration fetches it over the LAN and
passes on only the known fields. No Home Assistant imports here: the
tests load this module on its own.
"""

from __future__ import annotations

import asyncio
import json
from typing import Any

import aiohttp

LITGUI_PORT = 7777
FETCH_TIMEOUT = aiohttp.ClientTimeout(total=3)
# The plugin's reply is a few hundred bytes; anything past this is not it.
MAX_BODY = 8192
# Fields passed to the panel: strings only, each capped (apiBase may be null).
STATUS_FIELDS = ("state", "detail", "deviceId", "name", "origin", "apiBase")
MAX_FIELD = 512


def cloud_status_url(host: str) -> str:
    """The plugin's /api/cloud on `host` (IPv6 literals bracketed)."""
    if ":" in host and not host.startswith("["):
        host = f"[{host}]"
    return f"http://{host}:{LITGUI_PORT}/api/cloud"


def sanitize_status(payload: Any) -> dict[str, Any] | None:
    """Keep only the status fields the panel reads; None if not a status."""
    if not isinstance(payload, dict) or not isinstance(payload.get("state"), str):
        return None
    out: dict[str, Any] = {}
    for key in STATUS_FIELDS:
        value = payload.get(key)
        if isinstance(value, str):
            out[key] = value[:MAX_FIELD]
        elif key == "apiBase":
            out[key] = None
    return out


async def fetch_cloud_status(
    session: aiohttp.ClientSession, host: str
) -> dict[str, Any] | None:
    """GET the player's /api/cloud: the sanitized status, or None on any failure
    (no host, unreachable, timeout, non-200, redirect, oversized or non-JSON body)."""
    if not host:
        return None
    try:
        async with session.get(
            cloud_status_url(host), timeout=FETCH_TIMEOUT, allow_redirects=False
        ) as resp:
            if resp.status != 200:
                return None
            body = await resp.content.read(MAX_BODY + 1)
            if len(body) > MAX_BODY:
                return None
            return sanitize_status(json.loads(body))
    except (aiohttp.ClientError, asyncio.TimeoutError, ValueError):
        return None
