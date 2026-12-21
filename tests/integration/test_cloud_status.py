"""volumio_ws/cloud_status.py against real local HTTP servers standing in for the
LitGUI plugin's GET /api/cloud. The module has no Home Assistant imports, so it is
loaded on its own (the integration has no HA test harness); needs aiohttp only.
The websocket handler itself (admin check, hass.data wiring) is not covered here.

    python -m unittest discover -s tests/integration -v
"""

from __future__ import annotations

import asyncio
import gzip
import importlib.util
import json
import pathlib
import socket
import unittest

import aiohttp
from aiohttp import web

ROOT = pathlib.Path(__file__).resolve().parents[2]
_spec = importlib.util.spec_from_file_location(
    "volumio_ws_cloud_status", ROOT / "custom_components" / "volumio_ws" / "cloud_status.py"
)
cs = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(cs)

REPLY = {
    "state": "running",
    "detail": "tunnel healthy",
    "deviceId": "0b6f6a0e-3c1a-4c8e-9a43-0d6a1f0c2b11",
    "name": "Office",
    "origin": "https://preview.litgui.com",
    "apiBase": "https://preview.litgui.com",
}
# What reaches the panel: no deviceId, no origin (B5).
STATUS = {"state": "running", "detail": "tunnel healthy", "name": "Office", "apiBase": "https://preview.litgui.com"}

HOSTS = [f"127.0.0.{i}" for i in range(1, 7)]


def free_port() -> int:
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


async def stream(request: web.Request, chunks: list[bytes], headers: dict | None = None) -> web.StreamResponse:
    """A reply written in separate chunks, each flushed on its own. The client may hang up
    early (an oversized reply): the rest is then dropped."""
    resp = web.StreamResponse(headers={"Content-Type": "application/json", **(headers or {})})
    await resp.prepare(request)
    try:
        for chunk in chunks:
            await resp.write(chunk)
            await asyncio.sleep(0.02)
        await resp.write_eof()
    except ConnectionResetError:
        pass
    return resp


class Server(unittest.IsolatedAsyncioTestCase):
    """One server per loopback address in HOSTS, all on the same port; `reply` decides per request."""

    async def asyncSetUp(self) -> None:
        self.reply = lambda request: web.json_response(REPLY)
        self.requests: list[web.Request] = []
        self.active = 0
        self.max_active = 0

        async def handler(request: web.Request) -> web.StreamResponse:
            self.requests.append(request)
            self.active += 1
            self.max_active = max(self.max_active, self.active)
            try:
                result = self.reply(request)
                return await result if asyncio.iscoroutine(result) else result
            finally:
                self.active -= 1

        app = web.Application()
        app.router.add_route("*", "/{tail:.*}", handler)
        self.runner = web.AppRunner(app)
        await self.runner.setup()
        port = free_port()
        for host in HOSTS:
            await web.TCPSite(self.runner, host, port).start()
        self._port, self._timeout = cs.LITGUI_PORT, cs.FETCH_TIMEOUT
        cs.LITGUI_PORT = port
        self.session = aiohttp.ClientSession()

    async def asyncTearDown(self) -> None:
        cs.LITGUI_PORT, cs.FETCH_TIMEOUT = self._port, self._timeout
        await self.session.close()
        await self.runner.cleanup()

    async def fetch(self, host: str = "127.0.0.1"):
        return await cs.fetch_cloud_status(self.session, host)


class Fetch(Server):
    async def test_card_fields_only(self):
        self.reply = lambda r: web.json_response({**REPLY, "token": "x", "pairCode": "ABC", "nested": {"a": 1}})
        self.assertEqual(await self.fetch(), STATUS)
        [req] = self.requests
        self.assertEqual((req.method, req.path), ("GET", "/api/cloud"))
        self.assertEqual(req.host, f"127.0.0.1:{cs.LITGUI_PORT}")
        self.assertEqual(req.headers.get("Accept-Encoding"), "identity")

    async def test_null_or_missing_api_base_reads_null_and_non_strings_drop(self):
        self.reply = lambda r: web.json_response({"state": "idle", "detail": "waiting for pairing code", "apiBase": None, "name": 5})
        self.assertEqual(await self.fetch(), {"state": "idle", "detail": "waiting for pairing code", "apiBase": None})
        self.reply = lambda r: web.json_response({"state": "unavailable", "detail": "cloud service not running", "deviceId": ""})
        self.assertIsNone((await self.fetch())["apiBase"])

    async def test_long_fields_capped(self):
        self.reply = lambda r: web.json_response({**REPLY, "detail": "d" * 5000})
        self.assertEqual(len((await self.fetch())["detail"]), cs.MAX_FIELD)

    async def test_valid_reply_in_several_chunks_is_read_to_eof(self):
        body = json.dumps({**REPLY, "pad": "p" * 3000}).encode()
        third = len(body) // 3
        self.reply = lambda r: stream(r, [body[:third], body[third:2 * third], body[2 * third:]])
        self.assertEqual(await self.fetch(), STATUS)

    async def test_reply_at_the_cap_is_accepted_one_byte_over_is_not(self):
        base = json.dumps({**REPLY, "pad": ""}).encode()
        exact = json.dumps({**REPLY, "pad": "p" * (cs.MAX_BODY - len(base))}).encode()
        self.assertEqual(len(exact), cs.MAX_BODY)
        self.reply = lambda r: stream(r, [exact[:4000], exact[4000:]])
        self.assertEqual(await self.fetch(), STATUS)
        self.reply = lambda r: stream(r, [exact[:4000], exact[4000:], b" "])
        self.assertIsNone(await self.fetch())

    async def test_oversized_reply_whose_first_chunk_is_complete_json_is_rejected(self):
        first = json.dumps(REPLY).encode()
        self.reply = lambda r: stream(r, [first, b" " * cs.MAX_BODY])
        self.assertIsNone(await self.fetch())

    async def test_encoded_reply_is_rejected(self):
        packed = gzip.compress(json.dumps(REPLY).encode())
        self.reply = lambda r: web.Response(body=packed, headers={"Content-Type": "application/json", "Content-Encoding": "gzip"})
        self.assertIsNone(await self.fetch())
        self.reply = lambda r: web.Response(body=b"{}", headers={"Content-Type": "application/json", "Content-Encoding": "br"})
        self.assertIsNone(await self.fetch())
        # An explicit identity encoding is fine.
        self.reply = lambda r: web.Response(text=json.dumps(REPLY), headers={"Content-Type": "application/json", "Content-Encoding": "identity"})
        self.assertEqual(await self.fetch(), STATUS)

    async def test_refused_host_and_server_errors(self):
        for status in (403, 404, 500):
            self.reply = lambda r, s=status: web.json_response({"error": "forbidden"}, status=s)
            self.assertIsNone(await self.fetch(), status)

    async def test_redirect_not_followed(self):
        self.reply = lambda r: web.Response(status=302, headers={"Location": "/elsewhere"})
        self.assertIsNone(await self.fetch())
        self.assertEqual([r.path for r in self.requests], ["/api/cloud"])

    async def test_not_a_status(self):
        for body in ("<html>Volumio</html>", "[]", '"running"', '{"detail":"no state"}', '{"state":1}', "\xff\xfe"):
            self.reply = lambda r, b=body: web.Response(body=b.encode("latin-1"), content_type="application/json")
            self.assertIsNone(await self.fetch(), body)

    async def test_timeout(self):
        cs.FETCH_TIMEOUT = aiohttp.ClientTimeout(total=0.2)

        async def slow(r):
            await asyncio.sleep(1)
            return web.json_response(REPLY)

        self.reply = slow
        self.assertIsNone(await self.fetch())

    async def test_unreachable_and_invalid_host(self):
        self.assertIsNone(await cs.fetch_cloud_status(self.session, ""))
        self.assertIsNone(await cs.fetch_cloud_status(self.session, "127.0.0.1:80"))
        self.assertEqual(self.requests, [])
        cs.LITGUI_PORT = free_port()  # nothing listening
        self.assertIsNone(await self.fetch())


class Batch(Server):
    def players(self, n: int):
        return [(f"e{i}", HOSTS[i]) for i in range(n)]

    async def test_one_deeply_nested_reply_fails_only_that_player(self):
        nested = b"[" * 4000 + b"]" * 4000  # 8000 bytes: under the cap, deeper than json allows
        self.assertLessEqual(len(nested), cs.MAX_BODY)
        self.reply = lambda r: (
            web.Response(body=nested, content_type="application/json")
            if r.host.startswith("127.0.0.2:")
            else web.json_response(REPLY)
        )
        result = await cs.CloudStatusBatch().statuses(self.session, self.players(3))
        self.assertEqual(result, [STATUS, None, STATUS])

    async def test_concurrent_calls_share_one_batch_then_cache_for_ten_seconds(self):
        now = [100.0]
        batch = cs.CloudStatusBatch(clock=lambda: now[0])

        async def slowish(r):
            await asyncio.sleep(0.1)
            return web.json_response(REPLY)

        self.reply = slowish
        players = self.players(2)
        a, b = await asyncio.gather(batch.statuses(self.session, players), batch.statuses(self.session, players))
        self.assertEqual(a, [STATUS, STATUS])
        self.assertEqual(b, a)
        self.assertEqual(len(self.requests), 2)  # one per player, not per caller

        now[0] += 9.9
        self.assertEqual(await batch.statuses(self.session, players), a)
        self.assertEqual(len(self.requests), 2)  # cached

        now[0] += 0.2
        await batch.statuses(self.session, players)
        self.assertEqual(len(self.requests), 4)  # expired: fetched again

        await batch.statuses(self.session, players[:1])  # another player list: its own batch
        self.assertEqual(len(self.requests), 5)

    async def test_a_caller_going_away_does_not_cancel_the_shared_batch(self):
        batch = cs.CloudStatusBatch()

        async def slowish(r):
            await asyncio.sleep(0.2)
            return web.json_response(REPLY)

        self.reply = slowish
        players = self.players(1)
        first = asyncio.ensure_future(batch.statuses(self.session, players))
        await asyncio.sleep(0.05)
        second = asyncio.ensure_future(batch.statuses(self.session, players))
        first.cancel()
        self.assertEqual(await second, [STATUS])
        self.assertEqual(len(self.requests), 1)

    async def test_list_change_mid_batch_waits_and_never_more_than_four_fetches(self):
        async def slowish(r):
            await asyncio.sleep(0.15)
            return web.json_response(REPLY)

        self.reply = slowish
        batch = cs.CloudStatusBatch()
        first = asyncio.ensure_future(batch.statuses(self.session, self.players(6)))
        await asyncio.sleep(0.05)  # first batch running
        second = asyncio.ensure_future(batch.statuses(self.session, list(reversed(self.players(6)))))
        self.assertEqual(await first, [STATUS] * 6)
        self.assertEqual(await second, [STATUS] * 6)
        self.assertEqual(len(self.requests), 12)
        self.assertEqual(self.max_active, cs.MAX_CONCURRENT)

    async def test_an_older_batch_never_overwrites_the_newer_cache(self):
        async def by_host(r):
            # Player A (127.0.0.1) answers slowly, player B (127.0.0.2) at once.
            await asyncio.sleep(0.3 if r.host.startswith("127.0.0.1:") else 0)
            return web.json_response({**REPLY, "name": r.host.split(":")[0]})

        self.reply = by_host
        batch = cs.CloudStatusBatch()
        a, b = [("a", HOSTS[0])], [("b", HOSTS[1])]
        older = asyncio.ensure_future(batch.statuses(self.session, a))
        await asyncio.sleep(0.05)
        newer = asyncio.ensure_future(batch.statuses(self.session, b))
        self.assertEqual((await older)[0]["name"], "127.0.0.1")  # its own callers still get it
        self.assertEqual((await newer)[0]["name"], "127.0.0.2")
        n = len(self.requests)
        self.assertEqual((await batch.statuses(self.session, b))[0]["name"], "127.0.0.2")
        self.assertEqual(len(self.requests), n)  # B is the cached batch
        await batch.statuses(self.session, a)
        self.assertEqual(len(self.requests), n + 1)  # A was never cached over it

    async def test_a_b_a_the_first_batch_finishing_does_not_clear_the_current_task(self):
        seen = {}

        async def by_host(r):
            host = r.host.split(":")[0]
            seen[host] = seen.get(host, 0) + 1
            # A's first answer is quick, its later ones slow; B's quick.
            await asyncio.sleep(0.4 if host == HOSTS[0] and seen[host] > 1 else 0.1)
            return web.json_response(REPLY)

        self.reply = by_host
        ticks = iter(range(0, 10**6, 100))  # every cached result is already stale: only tracking can join
        batch = cs.CloudStatusBatch(clock=lambda: next(ticks))
        a, b = [("a", HOSTS[0])], [("b", HOSTS[1])]
        first_a = asyncio.ensure_future(batch.statuses(self.session, a))
        await asyncio.sleep(0.02)
        to_b = asyncio.ensure_future(batch.statuses(self.session, b))
        await asyncio.sleep(0.02)
        back_to_a = asyncio.ensure_future(batch.statuses(self.session, a))
        await first_a
        # The A batch now current is still tracked: a new caller joins it.
        joining = asyncio.ensure_future(batch.statuses(self.session, a))
        self.assertEqual(await asyncio.gather(to_b, back_to_a, joining), [[STATUS]] * 3)
        self.assertEqual(seen, {HOSTS[0]: 2, HOSTS[1]: 1})

    async def test_at_most_four_players_fetched_at_once(self):
        async def slowish(r):
            await asyncio.sleep(0.15)
            return web.json_response(REPLY)

        self.reply = slowish
        result = await cs.CloudStatusBatch().statuses(self.session, self.players(6))
        self.assertEqual(result, [STATUS] * 6)
        self.assertEqual(len(self.requests), 6)
        self.assertEqual(self.max_active, cs.MAX_CONCURRENT)


class Host(unittest.TestCase):
    def test_accepted_and_canonicalised(self):
        cases = {
            "192.168.1.26": "192.168.1.26",
            "volumio": "volumio",
            "Volumio.Local": "volumio.local",
            "my-player.lan": "my-player.lan",
            "fd00::26": "[fd00::26]",
            "[fd00::26]": "[fd00::26]",
            "[FD00:0:0:0:0:0:0:26]": "[fd00::26]",
            "::1": "[::1]",
        }
        for host, expected in cases.items():
            self.assertEqual(cs.canonical_host(host), expected, host)
        self.assertEqual(cs.cloud_status_url("[fd00::26]"), "http://[fd00::26]:7777/api/cloud")
        self.assertEqual(cs.cloud_status_url("fd00::26"), "http://[fd00::26]:7777/api/cloud")

    def test_refused(self):
        for host in (
            "", None, 5,
            "http://192.168.1.26",         # scheme
            "192.168.1.26/api",            # path
            "192.168.1.26:3000",           # port
            "volumio.local:3000",          # port
            "[fd00::26]:7777",             # port after IPv6
            "user@192.168.1.26",           # userinfo
            "volumio?x", "volumio#x",      # query, fragment
            "fe80::1%eth0", "[fe80::1%25eth0]",  # zone (%)
            "volumio local", " volumio", "volumio\n",  # whitespace
            "[[fd00::26]]", "[fd00::26", "fd00::26]", "[192.168.1.26]", "[volumio]",  # brackets
            "fd00::zz",                    # not IPv6
            "192.168.1", "1.2.3.04", "10.0.0.256", "0x7f.1",  # numeric last label (read as IPv4 by URL parsers)
            "-volumio", "volumio-", "vol_umio", "a..b", "volumio.",  # not a DNS name
            "a" * 64 + ".local",           # label too long
        ):
            self.assertIsNone(cs.canonical_host(host), repr(host))
            if isinstance(host, str):
                self.assertIsNone(cs.cloud_status_url(host), repr(host))


if __name__ == "__main__":
    unittest.main()
