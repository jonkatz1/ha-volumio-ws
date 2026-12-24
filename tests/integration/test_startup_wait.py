"""A request that makes Volumio look up songs waits until its MPD plugin has started.

coordinator.py and transport.py run with stand-ins for the few Home Assistant names they import.
Needs aiohttp. The Volumio tests run Volumio's own files and are skipped without them: see
LITGUI_VOLUMIO_DIRS in frontend/tests/startup-wait.test.mjs.

    python -m unittest discover -s tests/integration -v
"""

from __future__ import annotations

import asyncio
import gzip
import importlib
import json
import os
import pathlib
import socket
import sys
import types
import unittest
from urllib.parse import unquote

import aiohttp
from aiohttp import web

ROOT = pathlib.Path(__file__).resolve().parents[2]


def load(name: str):
    """A module of the integration, without its __init__ (that needs all of Home Assistant)."""
    ha = {
        "homeassistant": {},
        "homeassistant.core": {"HomeAssistant": object, "callback": lambda f: f},
        "homeassistant.helpers": {},
        "homeassistant.helpers.json": {"json_bytes": lambda v: json.dumps(v).encode(), "json_fragment": bytes},
        "homeassistant.helpers.aiohttp_client": {"async_get_clientsession": lambda hass: hass.session},
    }
    package = types.ModuleType("volumio_ws_startup")
    package.__path__ = [str(ROOT / "custom_components" / "volumio_ws")]
    saved = {m: sys.modules.get(m) for m in ha}
    try:
        for module, names in ha.items():
            sys.modules[module] = types.ModuleType(module)
            sys.modules[module].__dict__.update(names)
            sys.modules[module].__path__ = []
        sys.modules["volumio_ws_startup"] = package
        return importlib.import_module(f"volumio_ws_startup.{name}")
    finally:
        for module, old in saved.items():
            if old is None:
                del sys.modules[module]
            else:
                sys.modules[module] = old


co = load("coordinator")
SONG = {"uri": "mnt/NAS/Music/1.flac", "service": "mpd"}


def free_port() -> int:
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


class Hass:
    def __init__(self) -> None:
        self.loop = asyncio.get_running_loop()
        self.session = aiohttp.ClientSession()

    def async_create_background_task(self, coro, name):
        return self.loop.create_task(coro, name=name)


class Base(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self) -> None:
        self.hass = Hass()
        self.port = free_port()
        self.coordinator = co.VolumioWebSocketCoordinator(self.hass, "127.0.0.1", self.port, "p")

    async def asyncTearDown(self) -> None:
        await self.coordinator.async_disconnect()
        await self.hass.session.close()


class Waiting(Base):
    """Against a small socket server. `stats`: its answer about MPD, None = no answer."""

    async def asyncSetUp(self) -> None:
        await super().asyncSetUp()
        self.stats: object = ""
        self.events: list[str] = []
        self.data: list[tuple[str, object]] = []
        self.answer_lists = True
        self.names = ("START_ASK", "START_SILENT", "START_WAIT")
        self.saved = [getattr(co, n) for n in self.names]
        co.START_ASK, co.START_SILENT, co.START_WAIT = 0.05, 0.05, 2.0

        async def handler(request: web.Request) -> web.WebSocketResponse:
            self.ws = ws = web.WebSocketResponse()
            await ws.prepare(request)
            await ws.send_str('0{"sid":"s","pingInterval":25000,"pingTimeout":5000}')
            await ws.send_str("40")
            async for msg in ws:
                if not msg.data.startswith("42"):
                    continue
                event, data = (json.loads(msg.data[2:]) + [None])[:2]
                self.events.append(event)
                self.data.append((event, data))
                if event == "getMyCollectionStats" and self.stats is not None:
                    await ws.send_str("42" + json.dumps(["pushMyCollectionStats", self.stats]))
                elif event == "browseLibrary" and self.answer_lists:
                    await ws.send_str('42["pushBrowseLibrary",{"navigation":{"lists":[{"items":[{"uri":"a"}]}]}}]')
            return ws

        async def search(request: web.Request) -> web.Response:
            query = unquote(request.query["query"])  # as Volumio: decoded once more than the web server does
            await asyncio.sleep({"slow": 0.2, "never": 5}.get(query, 0))
            if query == "refused":
                return web.Response(status=500, text="{}")
            if query == "huge":
                return web.Response(body=b" " * (co.MAX_SEARCH + 1))
            if query == "deep":
                return web.Response(body=b"[" * 200_000)
            if query == "moved":
                raise web.HTTPFound("/api/v1/search?query=elsewhere")
            if query == "packed":
                body = json.dumps({"navigation": {"lists": []}}).encode()
                return web.Response(body=gzip.compress(body), headers={"Content-Encoding": "gzip"})
            nav = {"isSearchResult": True, "lists": [{"items": [{"uri": query}]}]}
            return web.json_response({"error": "No Result"} if query == "error" else {"navigation": nav})

        app = web.Application()
        app.router.add_get("/socket.io/", handler)
        app.router.add_get("/api/v1/search", search)
        self.runner = web.AppRunner(app)
        await self.runner.setup()
        await web.TCPSite(self.runner, "127.0.0.1", self.port).start()

    async def asyncTearDown(self) -> None:
        for name, value in zip(self.names, self.saved):
            setattr(co, name, value)
        await super().asyncTearDown()
        await self.runner.cleanup()

    async def test_running_player(self):
        self.stats = {"songs": 1}
        await self.coordinator.async_connect()
        self.assertEqual(await self.coordinator.async_list_favourites(), [{"uri": "a"}])
        await asyncio.sleep(0.3)
        self.assertEqual(self.events, ["getState", "getBrowseSources", "getMyCollectionStats", "browseLibrary"])

    async def test_starting_player(self):
        await self.coordinator.async_connect()
        c = self.coordinator
        calls = [
            asyncio.create_task(call)
            for call in (
                c.async_browse("favourites"), c.async_add_to_queue(SONG), c.async_replace_and_play(SONG),
                c.async_play_playlist("p"), c.async_enqueue_playlist("p"), c.async_add_to_favourites(SONG),
                c.async_add_to_playlist("p", "a"), c.async_search("abc"),
            )
        ]
        await asyncio.sleep(0.3)
        await c.async_emit("pause")
        await asyncio.sleep(0.05)
        self.assertEqual(set(self.events), {"getState", "getBrowseSources", "getMyCollectionStats", "pause"})
        self.events.clear()
        self.stats = {"songs": 1}
        found = (await asyncio.gather(*calls))[-1]
        self.assertEqual(found["navigation"]["lists"][0]["items"], [{"uri": "abc"}])
        # of the two that play at once, only the newer
        self.assertEqual(
            self.events[1:],
            ["browseLibrary", "addToQueue", "playPlaylist", "enqueue", "addToFavourites", "addToPlaylist"],
        )

    async def test_mpd_never_starts(self):
        co.START_WAIT = 0.3
        await self.coordinator.async_connect()
        self.assertFalse((await self.coordinator.async_add_to_queue(SONG))["success"])
        self.assertNotIn("addToQueue", self.events)

    async def test_question_never_answered(self):
        self.stats = None
        await self.coordinator.async_connect()
        self.assertTrue((await self.coordinator.async_add_to_queue(SONG))["success"])
        await asyncio.sleep(0.05)
        self.assertEqual(self.events.count("getMyCollectionStats"), 1)
        self.assertEqual(self.events[-1], "addToQueue")

    async def test_silence_after_not_yet_is_not_ready(self):
        await self.coordinator.async_connect()
        await asyncio.sleep(0.02)  # Volumio said ""
        self.stats = None
        co.START_WAIT = 0.4
        self.assertFalse((await self.coordinator.async_add_to_queue(SONG))["success"])
        self.assertNotIn("addToQueue", self.events)
        self.stats = {"songs": 1}
        self.assertTrue((await self.coordinator.async_add_to_queue(SONG))["success"])

    async def test_nothing_held_plays_after_a_stop(self):
        await self.coordinator.async_connect()
        play, add = (
            asyncio.create_task(call)
            for call in (self.coordinator.async_emit("replaceAndPlay", SONG), self.coordinator.async_emit("addToQueue", SONG))
        )
        await asyncio.sleep(0.02)
        await self.coordinator.async_emit("stop")
        self.stats = {"songs": 1}
        self.assertEqual(await asyncio.gather(play, add), [False, True])
        self.assertNotIn("replaceAndPlay", self.events)
        self.assertTrue(await self.coordinator.async_emit("replaceAndPlay", SONG))

    async def test_ready_just_before_the_connection_ends(self):
        await self.coordinator.async_connect()
        calls = [
            asyncio.create_task(call)
            for call in (self.coordinator.async_search("abc"), self.coordinator.async_add_to_queue(SONG))
        ]
        await asyncio.sleep(0.05)
        self.coordinator._started.set_result(True)
        await self.coordinator.async_disconnect()
        found, added = await asyncio.wait_for(asyncio.gather(*calls), 1)
        self.assertIsNone(found)
        self.assertFalse(added["success"])

    async def test_browse_without_uri(self):
        self.stats = {"songs": 1}
        await self.coordinator.async_connect()
        await self.coordinator.async_browse()
        self.assertEqual(self.data[-1][1]["uri"], "")

    async def test_connection_lost_while_waiting(self):
        await self.coordinator.async_connect()
        call = asyncio.create_task(self.coordinator.async_add_to_queue(SONG))
        await asyncio.sleep(0.1)
        await self.ws.close()
        self.assertFalse((await asyncio.wait_for(call, 1))["success"])
        self.assertNotIn("addToQueue", self.events)


class Late(Waiting):
    """Slow answers: they reach the request they belong to, or nobody."""

    async def asyncSetUp(self) -> None:
        await super().asyncSetUp()
        self.answer_lists = False
        self.stats = {"songs": 1}
        self.saved_answer, co.LIST_ANSWER = co.LIST_ANSWER, 0.3
        await self.coordinator.async_connect()

    async def asyncTearDown(self) -> None:
        co.LIST_ANSWER = self.saved_answer
        await super().asyncTearDown()

    async def push(self, uri: str, **extra) -> None:
        nav = {"lists": [{"items": [{"uri": uri}]}]}
        await self.ws.send_str("42" + json.dumps(["pushBrowseLibrary", {"navigation": nav, **extra}]))

    async def test_browse_answers_in_any_order(self):
        a, b = (asyncio.create_task(self.coordinator.async_browse(u)) for u in "ab")
        await asyncio.sleep(0.1)
        refs = [d["ref"] for e, d in self.data if e == "browseLibrary"]
        await self.push("b", ref=refs[1])
        self.assertEqual((await b)["navigation"]["lists"][0]["items"], [{"uri": "b"}])
        await self.push("a", ref=refs[0])
        self.assertEqual(await a, {"navigation": {"lists": [{"items": [{"uri": "a"}]}]}})

    async def test_browse_given_up(self):
        self.assertIsNone(await self.coordinator.async_browse("a"))
        self.assertIsNone(await self.coordinator.async_list_favourites())
        b = asyncio.create_task(self.coordinator.async_browse("b"))
        await asyncio.sleep(0.1)
        await self.push("a", ref=self.data[-3][1]["ref"])
        await asyncio.sleep(0.05)
        self.assertFalse(b.done())
        await self.push("b", ref=self.data[-1][1]["ref"])
        self.assertEqual((await b)["navigation"]["lists"][0]["items"], [{"uri": "b"}])

    async def test_searches_run_at_once_and_keep_their_answers(self):
        start = asyncio.get_running_loop().time()
        queries = ["slow", "AC/DC", "100% a+b", "\u00e9 & ?"]
        answers = await asyncio.gather(*(self.coordinator.async_search(q) for q in queries))
        self.assertEqual([a["navigation"]["lists"][0]["items"][0]["uri"] for a in answers], queries)
        self.assertLess(asyncio.get_running_loop().time() - start, 0.28)

    async def test_search_without_an_answer(self):
        for query in ("never", "error", "refused", "huge", "deep", "moved", "packed"):
            self.assertIsNone(await self.coordinator.async_search(query), query)
        self.assertTrue(self.coordinator.connected)

    async def test_list_nobody_asked_for(self):
        a = asyncio.create_task(self.coordinator.async_browse("a"))
        await asyncio.sleep(0.05)
        await self.push("a", ref=self.data[-1][1]["ref"])
        await a
        b = asyncio.create_task(self.coordinator.async_browse("b"))
        await asyncio.sleep(0.05)
        await self.push("favourites")
        await self.push("b", ref=self.data[-1][1]["ref"])
        self.assertEqual((await b)["navigation"]["lists"][0]["items"], [{"uri": "b"}])

    async def test_an_error_message_that_names_no_list_ends_none(self):
        a = asyncio.create_task(self.coordinator.async_browse("a"))
        await asyncio.sleep(0.05)
        await self.ws.send_str("42" + json.dumps(["pushToastMessage", {"type": "error"}]))
        await self.push("a", ref=self.data[-1][1]["ref"])
        self.assertEqual((await a)["navigation"]["lists"][0]["items"], [{"uri": "a"}])

    async def test_open_requests_end_with_the_connection(self):
        co.LIST_ANSWER = 5
        c = self.coordinator
        calls = [asyncio.create_task(call) for call in (c.async_browse("a"), c.async_list_playlists(), c.async_search("never"))]
        await asyncio.sleep(0.1)
        await c.async_disconnect()
        done, _ = await asyncio.wait(calls, timeout=0.5)
        self.assertEqual(len(done), 3)
        self.assertEqual([call.result() for call in calls], [None, [], None])

    async def test_a_cancelled_search_stops(self):
        call = asyncio.create_task(self.coordinator.async_search("never"))
        await asyncio.sleep(0.05)
        [search] = self.coordinator._searches
        call.cancel()
        await asyncio.wait([call, search], timeout=0.5)
        self.assertTrue(call.cancelled() and search.cancelled())

    # (the tests of Waiting ran already)
    test_running_player = test_starting_player = test_mpd_never_starts = None
    test_question_never_answered = test_connection_lost_while_waiting = test_browse_without_uri = None
    test_silence_after_not_yet_is_not_ready = test_nothing_held_plays_after_a_stop = None
    test_ready_just_before_the_connection_ends = None


DIRS = [d for d in os.environ.get("LITGUI_VOLUMIO_DIRS", "").split(";") if d]


@unittest.skipUnless(DIRS, "needs LITGUI_VOLUMIO_DIRS")
class Volumio(Base):
    async def test_lists_right_after_a_restart(self):
        for folder in DIRS:
            with self.subTest(folder):
                node = next(p for n in ("node.exe", "node") if (p := pathlib.Path(folder, n)).exists())
                player = await asyncio.create_subprocess_exec(
                    str(node), str(ROOT / "tests" / "startup" / "volumio-standin.cjs"), folder, str(self.port), "2000",
                    stdout=asyncio.subprocess.PIPE,
                )
                self.assertIn(b"listening", await asyncio.wait_for(player.stdout.readline(), 10))
                await self.coordinator.async_connect()
                favourites, tidal, found = await asyncio.gather(
                    self.coordinator.async_list_favourites(), self.coordinator.async_browse("tidal://x"),
                    self.coordinator.async_search("100% abc"),
                )
                self.assertTrue(found["navigation"]["isSearchResult"])
                self.assertEqual((len(favourites), len(tidal["navigation"]["lists"][0]["items"])), (3, 3))
                await asyncio.sleep(0.7)
                await self.coordinator.async_disconnect()
                self.assertIsNone(player.returncode)
                player.kill()
                out = await player.stdout.read()
                await player.wait()
                self.assertIn(b"mpd ready", out)
                self.assertNotIn(b"FATAL", out)


if __name__ == "__main__":
    unittest.main()
