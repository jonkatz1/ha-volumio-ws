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
from urllib.parse import urlsplit, urlunsplit

import aiohttp
from aiohttp.abc import AbstractResolver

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
    url: str,
    limit: int,
    *,
    player: str,
    method: str = "GET",
    payload: Any = None,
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
            timeout=FETCH_TIMEOUT,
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


async def fetch_json(session: aiohttp.ClientSession, url: str, **kwargs: Any) -> Any:
    """The JSON value of a reply."""
    body, _ = await fetch(session, url, MAX_JSON, **kwargs)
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
    session: aiohttp.ClientSession, url: str, *, player: str, allow_svg: bool = False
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
        url = urlsplit(albumart)
        host, port = url.hostname, url.port
    except ValueError:
        return None
    if url.scheme not in ("http", "https") or not host or "@" in url.netloc:
        return None
    if f"{url.scheme}://{url.netloc}".lower() == base_url.lower():
        return f"{base_url}/{albumart[len(base_url):].lstrip('/')}"
    if url.scheme == "http" and port not in (None, 80):
        return None
    try:
        if not _is_public(host):
            return None
    except ValueError:
        # A name: PublicResolver checks its addresses. A number as the last
        # label is an IPv4 address in another notation.
        if "." not in host or host.endswith(".local") or host.rpartition(".")[2].isdigit():
            return None
    if url.scheme == "https":
        return albumart
    netloc = url.netloc.removesuffix(":80")
    return urlunsplit(("https", netloc, url.path, url.query, ""))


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
    """A raster picture from a public host. `url` comes from picture_source,
    which refused addresses that aren't public; names are checked here."""
    connector = aiohttp.TCPConnector(resolver=PublicResolver())
    async with aiohttp.ClientSession(connector=connector) as session:
        return await fetch_picture(session, url, player=player)
