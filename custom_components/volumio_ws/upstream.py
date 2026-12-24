"""Every HTTP request the integration makes: bounded, and only where it belongs.

Volumio has no login and is reached over plain HTTP, so its replies, and the
picture addresses in them, are input like any other. The rules:

  - a reply is read up to a fixed size, never decompressed, and only when it
    is a 200: redirects are not followed;
  - Home Assistant fetches from the configured player, or a picture from a
    public address over https, never from anything else on the network;
  - a picture's type is read from its bytes, not from the reply.

No Home Assistant imports here: the tests load this module on its own.
"""

from __future__ import annotations

import asyncio
import ipaddress
import json
import socket
from collections import defaultdict
from typing import Any

import aiohttp
from aiohttp.abc import AbstractResolver
from yarl import URL

FETCH_TIMEOUT = aiohttp.ClientTimeout(total=10)
MAX_PICTURE = 10 * 1024 * 1024
MAX_JSON = 2 * 1024 * 1024
# Replies being read at once: for one player, so that a stalling one holds up
# only itself, and in all. The wait for a reply to begin is not counted:
# Volumio's artist art can hang (T49) and would block the rest.
MAX_READS = 4
MAX_READS_TOTAL = 16
_reads: defaultdict[str, asyncio.Semaphore] = defaultdict(lambda: asyncio.Semaphore(MAX_READS))
_all_reads = asyncio.Semaphore(MAX_READS_TOTAL)

SVG = "image/svg+xml"


class UpstreamError(Exception):
    """No usable reply. `status` is the HTTP status to answer in its place."""

    def __init__(self, reason: str, status: int = 502) -> None:
        super().__init__(reason)
        self.status = status


async def fetch(
    session: aiohttp.ClientSession,
    url: str | URL,
    limit: int,
    *,
    player: str,
    method: str = "GET",
    payload: Any = None,
    timeout: aiohttp.ClientTimeout | None = None,
) -> tuple[bytes, str]:
    """Body and declared media type of a 200 reply of at most `limit` bytes.

    `player` is the base URL of the player it is fetched for."""
    try:
        async with session.request(
            method,
            url,
            json=payload,
            headers={"Accept-Encoding": "identity"},
            auto_decompress=False,
            allow_redirects=False,
            timeout=timeout or FETCH_TIMEOUT,
        ) as resp:
            if resp.status != 200:
                raise UpstreamError(
                    f"HTTP {resp.status}", resp.status if resp.status >= 400 else 502
                )
            if resp.headers.get("Content-Encoding", "identity").strip().lower() != "identity":
                raise UpstreamError("encoded reply")
            if (resp.content_length or 0) > limit:
                raise UpstreamError("reply too large")
            body = bytearray()
            async with _reads[player], _all_reads:
                while chunk := await resp.content.read(limit + 1 - len(body)):
                    body += chunk
                    if len(body) > limit:
                        raise UpstreamError("reply too large")
            return bytes(body), resp.content_type
    except asyncio.TimeoutError as err:
        raise UpstreamError("timeout", 504) from err
    except (aiohttp.ClientError, OSError, ValueError) as err:
        raise UpstreamError(str(err) or type(err).__name__) from err


async def fetch_json(
    session: aiohttp.ClientSession, url: str, limit: int | None = None, **kwargs: Any
) -> Any:
    """The JSON value of a reply."""
    body, _ = await fetch(session, url, limit or MAX_JSON, **kwargs)
    try:
        return json.loads(body)
    except (ValueError, RecursionError) as err:
        raise UpstreamError("not JSON") from err


def picture_type(body: bytes) -> str | None:
    """Media type of a raster picture by its first bytes; None for anything else."""
    if body.startswith(b"\xff\xd8\xff"):
        return "image/jpeg"
    if body.startswith(b"\x89PNG\r\n\x1a\n"):
        return "image/png"
    if body.startswith((b"GIF87a", b"GIF89a")):
        return "image/gif"
    if body.startswith(b"RIFF") and body[8:12] == b"WEBP":
        return "image/webp"
    if body[4:12] in (b"ftypavif", b"ftypavis"):
        return "image/avif"
    if body.startswith(b"BM"):
        return "image/bmp"
    if body.startswith(b"\x00\x00\x01\x00"):
        return "image/x-icon"
    return None


async def fetch_picture(
    session: aiohttp.ClientSession, url: str | URL, *, player: str, allow_svg: bool = False
) -> tuple[bytes, str]:
    """A picture and its type. An SVG can carry script: a caller that allows
    it must serve it so that it can't run."""
    body, declared = await fetch(session, url, MAX_PICTURE, player=player)
    kind = picture_type(body)
    if kind is None and allow_svg and declared == SVG:
        kind = SVG
    if kind is None:
        raise UpstreamError("not a picture")
    return body, kind


# ── Where a picture may come from ────────────────────────────────────


def _is_public(address: str) -> bool:
    return ipaddress.ip_address(address.partition("%")[0]).is_global


def _may_be_public(url: URL) -> bool:
    """Whether the host aiohttp will connect to can be a public one.

    `url` is parsed as aiohttp does it: the host is in its final spelling.
    A literal address is decided here, because aiohttp asks no resolver
    about it; the addresses of a name are checked by PublicResolver.
    """
    host = url.raw_host or ""
    try:
        return _is_public(host)
    except ValueError:
        # A number as the last label is an IPv4 address in another notation.
        return "." in host and not host.endswith(".local") and not host.rpartition(".")[2].isdigit()


def picture_source(albumart: Any, base_url: str) -> str | None:
    """The address Home Assistant may fetch the player's `albumart` from.

    A path is a path on the player. An absolute URL must be the player's own
    or a public host's, which is always asked over https (radio logos are
    often listed as http://). None: not for Home Assistant to fetch.
    """
    if not isinstance(albumart, str):
        return None
    if albumart.startswith("/"):
        return f"{base_url}{albumart}"
    try:
        url = URL(albumart)
        if url.scheme not in ("http", "https") or not url.raw_host or url.raw_user is not None:
            return None
        if url.origin() == URL(base_url).origin():
            return f"{base_url}{url.raw_path_qs}"
        if url.scheme == "http" and url.port != 80:
            return None
        if not _may_be_public(url):
            return None
        if url.scheme == "http":
            url = url.with_port(None).with_scheme("https")
        return str(url)
    except ValueError:
        return None


class PublicResolver(AbstractResolver):
    """Resolves names to their public addresses only. The connection goes to
    the address that was checked, so a name can't change in between."""

    def __init__(self) -> None:
        self._inner = aiohttp.ThreadedResolver()

    async def resolve(
        self, host: str, port: int = 0, family: int = socket.AF_INET
    ) -> list[Any]:
        found = await self._inner.resolve(host, port, family)
        public = [entry for entry in found if _is_public(entry["host"])]
        if not public:
            raise OSError(f"{host} has no public address")
        return public

    async def close(self) -> None:
        await self._inner.close()


async def fetch_public_picture(url: str, *, player: str) -> tuple[bytes, str]:
    """A raster picture from a public host."""
    target = URL(url)
    if not _may_be_public(target):
        raise UpstreamError("not a public address")
    connector = aiohttp.TCPConnector(resolver=PublicResolver())
    async with aiohttp.ClientSession(connector=connector) as session:
        return await fetch_picture(session, target, player=player)
