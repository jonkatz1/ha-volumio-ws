"""volumio_ws/upstream.py against real local HTTP servers: reply sizes, redirects, picture types and
the addresses Home Assistant may fetch from. The module has no Home Assistant imports; needs aiohttp.

    python -m unittest discover -s tests/integration -v
"""

from __future__ import annotations

import asyncio
import functools
import gzip
import importlib.util
import pathlib
import unittest
from unittest import mock

import aiohttp
from aiohttp import web

ROOT = pathlib.Path(__file__).resolve().parents[2]
_spec = importlib.util.spec_from_file_location(
    "volumio_ws_upstream", ROOT / "custom_components" / "volumio_ws" / "upstream.py"
)
up = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(up)

JPEG = b"\xff\xd8\xff\xe0" + b"j" * 100
PNG = b"\x89PNG\r\n\x1a\n" + b"p" * 100
SVG = b'<svg xmlns="http://www.w3.org/2000/svg"/>'
PLAYER = "http://192.168.1.20:3000"
fetch, fetch_json, fetch_picture, fetch_public_picture = (
    functools.partial(f, player=PLAYER)
    for f in (up.fetch, up.fetch_json, up.fetch_picture, up.fetch_public_picture)
)


class Server(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self) -> None:
        up._reads.clear()  # a semaphore belongs to one event loop, and each test has its own
        up._all_reads = asyncio.Semaphore(up.MAX_READS_TOTAL)
        self.reply = lambda request: web.Response(body=JPEG, content_type="image/jpeg")
        self.paths: list[str] = []

        async def handler(request: web.Request) -> web.StreamResponse:
            self.paths.append(request.path)
            result = self.reply(request)
            return await result if asyncio.iscoroutine(result) else result

        app = web.Application()
        app.router.add_route("*", "/{tail:.*}", handler)
        self.runner = web.AppRunner(app, shutdown_timeout=0)
        await self.runner.setup()
        site = web.TCPSite(self.runner, "127.0.0.1", 0)
        await site.start()
        self.port = site._server.sockets[0].getsockname()[1]
        self.base = f"http://127.0.0.1:{self.port}"
        self.session = aiohttp.ClientSession()

    async def asyncTearDown(self) -> None:
        await self.session.close()
        await self.runner.cleanup()

    async def fails(self, coro, reason: str) -> up.UpstreamError:
        with self.assertRaisesRegex(up.UpstreamError, reason) as caught:
            await coro
        return caught.exception


class Fetch(Server):
    async def test_body_and_type_up_to_the_limit(self):
        self.reply = lambda r: web.Response(body=b"x" * 50, content_type="text/plain")
        self.assertEqual(await fetch(self.session, self.base, 50), (b"x" * 50, "text/plain"))
        await self.fails(fetch(self.session, self.base, 49), "too large")

    async def test_a_reply_without_a_length_stops_at_the_limit(self):
        sent = 0

        async def endless(request):
            nonlocal sent
            resp = web.StreamResponse()
            await resp.prepare(request)
            try:
                while sent < 200:
                    await resp.write(b"x" * 65536)
                    sent += 1
            except ConnectionError:
                pass
            return resp

        self.reply = endless
        await self.fails(fetch(self.session, self.base, 100_000), "too large")
        self.assertLess(sent, 200, "the connection is dropped, not read to its end")

    async def test_a_compressed_reply_is_refused(self):
        self.reply = lambda r: web.Response(
            body=gzip.compress(b"0" * 1_000_000), headers={"Content-Encoding": "gzip"}
        )
        await self.fails(fetch(self.session, self.base, 10_000), "encoded")

    async def test_redirects_are_not_followed(self):
        for status in (301, 302, 307, 308):
            self.paths.clear()
            self.reply = lambda r: web.Response(status=status, headers={"Location": "/elsewhere"})
            for method, payload in (("GET", None), ("POST", {"a": 1})):
                err = await self.fails(
                    fetch(self.session, self.base + "/start", 100, method=method, payload=payload),
                    f"HTTP {status}",
                )
                self.assertEqual(err.status, 502)
            self.assertEqual(self.paths, ["/start", "/start"])

    async def test_errors_carry_the_status_to_answer(self):
        self.reply = lambda r: web.Response(status=404)
        self.assertEqual((await self.fails(fetch(self.session, self.base, 9), "HTTP 404")).status, 404)
        await self.runner.cleanup()
        self.assertEqual((await self.fails(fetch(self.session, self.base, 9), ".")).status, 502)

    async def test_json(self):
        self.reply = lambda r: web.json_response({"a": [1]})
        self.assertEqual(await fetch_json(self.session, self.base), {"a": [1]})
        for body in (b"<html>", b"\xff\xfe\xfd", b"[" * 200_000):
            self.reply = lambda r: web.Response(body=body, content_type="application/json")
            await self.fails(fetch_json(self.session, self.base), "not JSON")

    async def test_replies_that_never_begin_do_not_hold_up_the_others(self):
        """T49: Volumio's artist art can hang without sending anything."""
        gate = asyncio.Event()

        async def hang(request):
            await gate.wait()
            return web.Response()

        self.reply = lambda r: hang(r) if r.path == "/hang" else web.Response(body=JPEG)
        hung = [
            asyncio.create_task(fetch(self.session, self.base + "/hang", 100))
            for _ in range(up.MAX_READS * 3)
        ]
        while len(self.paths) < len(hung):
            await asyncio.sleep(0.01)
        body, _ = await asyncio.wait_for(fetch(self.session, self.base, 1000), 2)
        self.assertEqual(body, JPEG)
        gate.set()
        await asyncio.gather(*hung)

    async def test_a_player_whose_replies_stall_holds_up_only_itself(self):
        gate = asyncio.Event()

        async def stall(request):
            resp = web.StreamResponse()
            await resp.prepare(request)
            await resp.write(b"x")
            await gate.wait()
            return resp

        self.reply = lambda r: stall(r) if r.path == "/stall" else web.Response(body=JPEG)
        stalled = [
            asyncio.create_task(fetch(self.session, self.base + "/stall", 100))
            for _ in range(up.MAX_READS_TOTAL)
        ]
        while len(self.paths) < len(stalled) or not up._reads[PLAYER].locked():
            await asyncio.sleep(0.01)
        body, _ = await asyncio.wait_for(
            up.fetch(self.session, self.base, 1000, player="http://192.168.1.21:3000"), 2
        )
        self.assertEqual(body, JPEG)
        gate.set()
        await asyncio.gather(*stalled)

    async def test_few_replies_are_read_at_once(self):
        reading = peak = 0
        real = aiohttp.StreamReader.read

        async def read(stream, n=-1):
            nonlocal reading, peak
            reading += 1
            peak = max(peak, reading)
            await asyncio.sleep(0.01)
            try:
                return await real(stream, n)
            finally:
                reading -= 1

        with mock.patch.object(aiohttp.StreamReader, "read", read):
            await asyncio.gather(*(fetch(self.session, self.base, 1000) for _ in range(20)))
            self.assertEqual(peak, up.MAX_READS)
            peak = 0
            await asyncio.gather(
                *(
                    up.fetch(self.session, self.base, 1000, player=f"http://192.168.1.{i // 5}:3000")
                    for i in range(60)
                )
            )
        self.assertEqual(peak, up.MAX_READS_TOTAL)


class Pictures(Server):
    def serve(self, body: bytes, declared: str) -> None:
        self.reply = lambda r: web.Response(body=body, headers={"Content-Type": declared})

    async def test_the_type_is_the_type_of_the_bytes(self):
        for body, kind in (
            (JPEG, "image/jpeg"), (PNG, "image/png"), (b"GIF89a...", "image/gif"),
            (b"RIFF\0\0\0\0WEBPVP8 ", "image/webp"), (b"\0\0\0\x1cftypavif", "image/avif"),
            (b"BM....", "image/bmp"), (b"\0\0\1\0\1\0", "image/x-icon"),
        ):
            for declared in ("image/jpeg", "binary/octet-stream", "text/html", "image/svg+xml"):
                self.serve(body, declared)
                self.assertEqual(await fetch_picture(self.session, self.base, allow_svg=True), (body, kind))

    async def test_anything_else_is_refused(self):
        for declared in ("text/html", "image/jpeg", "application/xhtml+xml", "image/foo+xml"):
            self.serve(b"<html><body>hi</body></html>", declared)
            await self.fails(fetch_picture(self.session, self.base, allow_svg=True), "not a picture")

    async def test_svg_only_where_it_is_allowed(self):
        self.serve(SVG, "image/svg+xml; charset=utf-8")
        self.assertEqual(await fetch_picture(self.session, self.base, allow_svg=True), (SVG, "image/svg+xml"))
        await self.fails(fetch_picture(self.session, self.base), "not a picture")


class Sources(unittest.TestCase):
    def test_what_home_assistant_may_fetch(self):
        for albumart, source in {
            # local art, as Volumio sends it
            "/albumart?cacheid=1&web=Fred%20again../x": f"{PLAYER}/albumart?cacheid=1&web=Fred%20again../x",
            f"{PLAYER}/albumart?x=1": f"{PLAYER}/albumart?x=1",
            # a path is always a path on the player
            "//10.0.0.1/x": f"{PLAYER}//10.0.0.1/x",
            "/@10.0.0.1/x": f"{PLAYER}/@10.0.0.1/x",
            # Qobuz and Tidal
            "https://static.qobuz.com/images/covers/a_600.jpg": "https://static.qobuz.com/images/covers/a_600.jpg",
            "https://resources.tidal.com/images/a/640x640.jpg": "https://resources.tidal.com/images/a/640x640.jpg",
            # radio logos listed as http are asked over https
            "http://cdn-profiles.tunein.com/s1/logoq.png?t=1": "https://cdn-profiles.tunein.com/s1/logoq.png?t=1",
            "http://logos.example.com:80/a.png": "https://logos.example.com/a.png",
        }.items():
            self.assertEqual(up.picture_source(albumart, PLAYER), source, albumart)

    def test_what_it_may_not(self):
        for albumart in (
            None, "", 5, ["/x"], "fa fa-music", "ftp://a.example.com/x", "file:///etc/passwd", "data:image/png,x",
            "http://127.0.0.1:8123/x", "https://127.0.0.1/x", "http://localhost/x", "https://localhost/x",
            "https://[::1]/x", "https://[::ffff:127.0.0.1]/x", "https://[fe80::1%25eth0]/x",
            "http://192.168.1.50:9790/minimserver/a.jpg", "https://10.1.2.3/x", "https://172.30.32.1/x",
            "https://169.254.1.1/x", "https://0.0.0.0/x", "https://012.0.0.5/x", "https://127.1/x",
            "http://supervisor/x", "https://homeassistant.local:8123/x", "http://logos.example.com:8080/a.png",
            "https://user@logos.example.com/a.png", f"{PLAYER}@logos.example.com/a.png",
            "http://192.168.1.20:3001/albumart", "https://logos.example.com:99999/x", "https://[bad/x",
            # other spellings of an address
            "https://\uff11\uff12\uff17.0.0.1/x", "https://\u2460\u2461\u2466.0.0.1/x", "https://10\u30020.0.1/x",
        ):
            self.assertIsNone(up.picture_source(albumart, PLAYER), albumart)


def resolves_to(*addresses: str):
    async def resolve(self, host, port=0, family=0):
        return [
            {"hostname": host, "host": a, "port": port, "family": family, "proto": 0, "flags": 0}
            for a in addresses
        ]

    return mock.patch.object(aiohttp.ThreadedResolver, "resolve", resolve)


class PublicOnly(Server):
    async def test_a_name_on_the_home_network_is_never_contacted(self):
        for address in ("127.0.0.1", "192.168.1.1", "172.30.32.1", "::1", "::ffff:127.0.0.1"):
            with resolves_to(address):
                await self.fails(fetch_public_picture(f"http://logos.example.com:{self.port}/a.jpg"), ".")
        self.assertEqual(self.paths, [])

    async def test_an_address_is_checked_as_it_is_connected_to(self):
        for host in ("127.0.0.1", "\uff11\uff12\uff17.0.0.1", "127\u30020.0.1"):
            await self.fails(fetch_public_picture(f"http://{host}:{self.port}/a.jpg"), "not a public address")
        self.assertEqual(self.paths, [])

    async def test_only_the_public_addresses_of_a_name_are_used(self):
        with resolves_to("10.0.0.1", "93.184.216.34", "127.0.0.1"):
            found = await up.PublicResolver().resolve("logos.example.com", 443)
        self.assertEqual([entry["host"] for entry in found], ["93.184.216.34"])

    async def test_a_public_picture_is_fetched(self):
        with resolves_to("127.0.0.1"), mock.patch.object(up, "_is_public", lambda a: True):
            got = await fetch_public_picture(f"http://logos.example.com:{self.port}/a.jpg")
        self.assertEqual(got, (JPEG, "image/jpeg"))
        self.assertEqual(self.paths, ["/a.jpg"])


if __name__ == "__main__":
    unittest.main()
