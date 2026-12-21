"""Read-only LitGUI cloud status of a player, for the panel's Settings card.

The LitGUI plugin on each player answers GET http://<host>:7777/api/cloud
with its tunnel service's status snapshot (state, detail, deviceId, name,
origin) plus `apiBase` (root's api-base file, an https origin or null).
The card needs state, detail, name and apiBase; only those are passed on.
Pairing stays on the player's own page; nothing here writes to the player.

The panel cannot fetch the player itself (HA over https, the player over
plain http, no CORS), so the integration fetches it over the LAN. No Home
Assistant imports here: the tests load this module on its own.
"""

from __future__ import annotations

import asyncio
import ipaddress
import json
import re
import time
from collections.abc import Callable, Sequence
from typing import Any

import aiohttp

LITGUI_PORT = 7777
FETCH_TIMEOUT = aiohttp.ClientTimeout(total=3)
# The plugin's reply is a few hundred bytes; anything past this is not it.
MAX_BODY = 8192
# Fields passed to the panel: strings only, each capped (apiBase may be null).
STATUS_FIELDS = ("state", "detail", "name", "apiBase")
MAX_FIELD = 512
# All players' statuses are fetched as one batch, reused for this long.
CACHE_SECONDS = 10.0
MAX_CONCURRENT = 4

_LABEL = re.compile(r"^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$")
# A last label like this makes URL parsers read the host as an IPv4 number.
_NUMERIC_LABEL = re.compile(r"^(0x[0-9a-f]*|[0-9]+)$")


def canonical_host(host: Any) -> str | None:
    """The configured host as it goes into the URL, or None if it is not one.

    Accepted: an IPv4 literal, an IPv6 literal (bare or in one pair of
    brackets; returned in exactly one pair) or a DNS host name (returned
    lower-case). Anything carrying a scheme, path, port, userinfo, query,
    fragment, zone (%) or whitespace is refused.
    """
    if not isinstance(host, str) or not host or len(host) > 253:
        return None
    if any(c.isspace() or c in "/?#%@\\" for c in host):
        return None
    bracketed = host.startswith("[") and host.endswith("]")
    inner = host[1:-1] if bracketed else host
    if "[" in inner or "]" in inner:
        return None
    if ":" in inner:
        try:
            return f"[{ipaddress.IPv6Address(inner).compressed}]"
        except ValueError:
            return None  # host:port, scheme:..., or not IPv6
    if bracketed:
        return None  # brackets around something that is not IPv6
    try:
        return str(ipaddress.IPv4Address(host))
    except ValueError:
        pass
    name = host.lower()
    labels = name.split(".")
    if not all(_LABEL.match(label) for label in labels) or _NUMERIC_LABEL.match(labels[-1]):
        return None
    return name


def cloud_status_url(host: str) -> str | None:
    """The plugin's /api/cloud on `host`, or None for an invalid host."""
    canonical = canonical_host(host)
    return f"http://{canonical}:{LITGUI_PORT}/api/cloud" if canonical else None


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


def parse_status(body: bytes) -> dict[str, Any] | None:
    """One player's reply body -> sanitized status; None for anything else.
    A malformed or too deeply nested body fails this player only."""
    try:
        return sanitize_status(json.loads(body))
    except (ValueError, RecursionError):
        return None


async def _read_capped(resp: aiohttp.ClientResponse) -> bytes | None:
    """The body, read through EOF or the first byte over MAX_BODY; None if over."""
    body = bytearray()
    while len(body) <= MAX_BODY:
        chunk = await resp.content.read(MAX_BODY + 1 - len(body))
        if not chunk:
            return bytes(body)
        body += chunk
    return None


async def fetch_cloud_status(
    session: aiohttp.ClientSession, host: str
) -> dict[str, Any] | None:
    """GET the player's /api/cloud: the sanitized status, or None on any failure
    (invalid host, unreachable, timeout, non-200, redirect, encoded, oversized or
    malformed body)."""
    url = cloud_status_url(host)
    if url is None:
        return None
    try:
        async with session.get(
            url,
            headers={"Accept-Encoding": "identity"},
            auto_decompress=False,
            timeout=FETCH_TIMEOUT,
            allow_redirects=False,
        ) as resp:
            if resp.status != 200:
                return None
            if resp.headers.get("Content-Encoding", "identity").strip().lower() != "identity":
                return None
            body = await _read_capped(resp)
    except (aiohttp.ClientError, asyncio.TimeoutError, ValueError):
        return None
    return None if body is None else parse_status(body)


class CloudStatusBatch:
    """Every player's status as one batch; one instance per HA instance (kept in
    hass.data). Concurrent callers share the batch in flight, a finished batch is
    reused for CACHE_SECONDS. A different player list (entry added, removed or
    re-pointed) gets its own batch, which waits for the running one: batches run
    one at a time, and all of them share one MAX_CONCURRENT-slot semaphore, so at
    most MAX_CONCURRENT players are fetched at once. Only the current batch (by
    task identity) publishes its result to the cache and clears the tracking; a
    superseded batch still answers its own callers."""

    def __init__(self, clock: Callable[[], float] = time.monotonic) -> None:
        self._clock = clock
        self._key: tuple[tuple[str, str], ...] | None = None
        self._at = 0.0
        self._result: list[dict[str, Any] | None] | None = None
        self._task: asyncio.Task | None = None
        self._task_key: tuple[tuple[str, str], ...] | None = None
        self._limit = asyncio.Semaphore(MAX_CONCURRENT)
        self._running = asyncio.Lock()

    async def statuses(
        self, session: aiohttp.ClientSession, players: Sequence[tuple[str, str]]
    ) -> list[dict[str, Any] | None]:
        """Status per (entry_id, host), in order."""
        key = tuple(players)
        if (
            self._result is not None
            and self._key == key
            and self._clock() - self._at < CACHE_SECONDS
        ):
            return self._result
        if self._task is None or self._task_key != key:
            self._task_key = key
            self._task = asyncio.ensure_future(self._run(session, key))
        # Shielded: a caller that goes away does not cancel the shared batch.
        return await asyncio.shield(self._task)

    async def _run(
        self, session: aiohttp.ClientSession, key: tuple[tuple[str, str], ...]
    ) -> list[dict[str, Any] | None]:
        me = asyncio.current_task()

        async def one(host: str) -> dict[str, Any] | None:
            async with self._limit:
                return await fetch_cloud_status(session, host)

        try:
            async with self._running:
                result = list(await asyncio.gather(*(one(host) for _, host in key)))
            if self._task is me:
                self._key, self._at, self._result = key, self._clock(), result
            return result
        finally:
            if self._task is me:
                self._task = None
                self._task_key = None
