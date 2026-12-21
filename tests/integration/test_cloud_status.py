"""volumio_ws/cloud_status.py against a real local HTTP server standing in for the
LitGUI plugin's GET /api/cloud. The module has no Home Assistant imports, so it is
loaded on its own (the integration has no HA test harness); needs aiohttp only.

    python -m unittest discover -s tests/integration -v
"""

from __future__ import annotations

import asyncio
import importlib.util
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

STATUS = {
    "state": "running",
    "detail": "tunnel healthy",
    "deviceId": "0b6f6a0e-3c1a-4c8e-9a43-0d6a1f0c2b11",
    "name": "Office",
    "origin": "https://preview.litgui.com",
    "apiBase": "https://preview.litgui.com",
}


def free_port() -> int:
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


class CloudStatusFetch(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self) -> None:
        self.reply = lambda request: web.json_response(STATUS)
        self.requests: list[web.Request] = []

        async def handler(request: web.Request) -> web.StreamResponse:
            self.requests.append(request)
            result = self.reply(request)
            return await result if asyncio.iscoroutine(result) else result

        app = web.Application()
        app.router.add_route("*", "/{tail:.*}", handler)
        self.runner = web.AppRunner(app)
        await self.runner.setup()
        port = free_port()
        await web.TCPSite(self.runner, "127.0.0.1", port).start()
        self._port, self._timeout = cs.LITGUI_PORT, cs.FETCH_TIMEOUT
        cs.LITGUI_PORT = port
        self.session = aiohttp.ClientSession()

    async def asyncTearDown(self) -> None:
        cs.LITGUI_PORT, cs.FETCH_TIMEOUT = self._port, self._timeout
        await self.session.close()
        await self.runner.cleanup()

    async def fetch(self):
        return await cs.fetch_cloud_status(self.session, "127.0.0.1")

    async def test_status_fields_only(self):
        self.reply = lambda r: web.json_response({**STATUS, "token": "x", "pairCode": "ABC", "nested": {"a": 1}})
        self.assertEqual(await self.fetch(), STATUS)
        [req] = self.requests
        self.assertEqual((req.method, req.path), ("GET", "/api/cloud"))
        self.assertEqual(req.host, f"127.0.0.1:{cs.LITGUI_PORT}")

    async def test_null_or_missing_api_base_reads_null_and_non_strings_drop(self):
        self.reply = lambda r: web.json_response({"state": "idle", "detail": "waiting for pairing code", "deviceId": "", "apiBase": None, "name": 5})
        self.assertEqual(
            await self.fetch(),
            {"state": "idle", "detail": "waiting for pairing code", "deviceId": "", "apiBase": None},
        )
        self.reply = lambda r: web.json_response({"state": "unavailable", "detail": "cloud service not running", "deviceId": ""})
        self.assertIsNone((await self.fetch())["apiBase"])

    async def test_long_fields_capped(self):
        self.reply = lambda r: web.json_response({**STATUS, "detail": "d" * 5000})
        self.assertEqual(len((await self.fetch())["detail"]), cs.MAX_FIELD)

    async def test_refused_host_and_server_errors(self):
        for status in (403, 404, 500):
            self.reply = lambda r, s=status: web.json_response({"error": "forbidden"}, status=s)
            self.assertIsNone(await self.fetch(), status)

    async def test_redirect_not_followed(self):
        self.reply = lambda r: web.Response(status=302, headers={"Location": "/elsewhere"})
        self.assertIsNone(await self.fetch())
        self.assertEqual([r.path for r in self.requests], ["/api/cloud"])

    async def test_not_a_status(self):
        for body in ("<html>Volumio</html>", "[]", '"running"', '{"detail":"no state"}', '{"state":1}'):
            self.reply = lambda r, b=body: web.Response(text=b, content_type="application/json")
            self.assertIsNone(await self.fetch(), body)

    async def test_oversized_body(self):
        self.reply = lambda r: web.json_response({**STATUS, "pad": "p" * (cs.MAX_BODY + 1)})
        self.assertIsNone(await self.fetch())

    async def test_timeout(self):
        cs.FETCH_TIMEOUT = aiohttp.ClientTimeout(total=0.2)

        async def slow(r):
            await asyncio.sleep(1)
            return web.json_response(STATUS)

        self.reply = slow
        self.assertIsNone(await self.fetch())

    async def test_unreachable_and_no_host(self):
        cs.LITGUI_PORT = free_port()  # nothing listening
        self.assertIsNone(await self.fetch())
        self.assertIsNone(await cs.fetch_cloud_status(self.session, ""))


class CloudStatusUrl(unittest.TestCase):
    def test_hosts(self):
        self.assertEqual(cs.cloud_status_url("192.168.1.26"), "http://192.168.1.26:7777/api/cloud")
        self.assertEqual(cs.cloud_status_url("volumio.local"), "http://volumio.local:7777/api/cloud")
        self.assertEqual(cs.cloud_status_url("fe80::1"), "http://[fe80::1]:7777/api/cloud")


if __name__ == "__main__":
    unittest.main()
