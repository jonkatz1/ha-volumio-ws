"""A request that makes Volumio look up songs waits until its MPD plugin has started.

coordinator.py and transport.py run with stand-ins for the few Home Assistant names they import.
Needs aiohttp. The Volumio tests run Volumio's own files and are skipped without them: see
LITGUI_VOLUMIO_DIRS in frontend/tests/startup-wait.test.mjs.

    python -m unittest discover -s tests/integration -v
"""

from __future__ import annotations

import asyncio
import importlib
import json
import os
import pathlib
import socket
import sys
import types
import unittest

import aiohttp
from aiohttp import web

ROOT = pathlib.Path(__file__).resolve().parents[2]


def load(name: str):
    """A module of the integration, without its __init__ (that needs all of Home Assistant)."""
    ha = {
        "homeassistant": {},
        "homeassistant.core": {"HomeAssistant": object, "callback": lambda f: f},
        "homeassistant.helpers": {},
        "homeassistant.helpers.aiohttp_client": {"async_get_clientsession": lambda hass: hass.session},
    }
    package = types.ModuleType("volumio_ws_startup")
    package.__path__ = [str(ROOT / "custom_components" / "volumio_ws")]
    saved = {m: sys.modules.get(m) for m in ha}
    try:
        for module, names in ha.items():
            sys.modules[module] = types.ModuleType(module)
            sys.modules[module].__dict__.update(names)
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
                elif event == "browseLibrary":
                    await ws.send_str('42["pushBrowseLibrary",{"navigation":{"lists":[{"items":[{"uri":"a"}]}]}}]')
            return ws

        app = web.Application()
        app.router.add_get("/socket.io/", handler)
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
        await asyncio.gather(*calls[:-1])
        # of the two that play at once, only the newer
        self.assertEqual(
            self.events[1:],
            ["browseLibrary", "addToQueue", "playPlaylist", "enqueue", "addToFavourites", "addToPlaylist", "search"],
        )
        calls[-1].cancel()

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
                favourites, tidal = await asyncio.gather(
                    self.coordinator.async_list_favourites(), self.coordinator.async_browse("tidal://x")
                )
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
