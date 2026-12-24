"""The integration's own use of the player's input: the art view, the media player's picture, the
metadata proxy, the version fetch, the transport's timers and tasks, and queue subscriptions.

Home Assistant is not installed here: the few names the modules import from it are stood in for
below, the rest is the integration's real code against local HTTP servers. Needs aiohttp only.

    python -m unittest discover -s tests/integration -v
"""

from __future__ import annotations

import asyncio
import base64
import importlib
import json
import pathlib
import sys
import types
import unittest
from unittest import mock

import aiohttp
from aiohttp import web

from test_upstream import JPEG, SVG, Server

ROOT = pathlib.Path(__file__).resolve().parents[2]


def _stand_in_for_home_assistant() -> None:
    def same(value):
        return value

    ha = {
        name: mock.MagicMock()
        for name in (
            "homeassistant", "homeassistant.auth", "homeassistant.auth.permissions",
            "homeassistant.auth.permissions.const", "homeassistant.components", "homeassistant.components.frontend",
            "homeassistant.components.http", "homeassistant.components.media_player",
            "homeassistant.components.websocket_api", "homeassistant.config_entries",
            "homeassistant.const", "homeassistant.core", "homeassistant.exceptions",
            "homeassistant.helpers", "homeassistant.helpers.aiohttp_client",
            "homeassistant.helpers.entity_platform", "homeassistant.helpers.json",
            "homeassistant.helpers.typing", "homeassistant.util", "homeassistant.util.dt", "voluptuous",
        )
    }
    ha["homeassistant.core"].callback = same
    ha["homeassistant.components.http"].HomeAssistantView = type("HomeAssistantView", (), {})
    ha["homeassistant.components.media_player"].MediaPlayerEntity = type("MediaPlayerEntity", (), {})
    ha["homeassistant.helpers.aiohttp_client"].async_get_clientsession = lambda hass: hass.session
    ha["homeassistant.helpers.json"].json_bytes = lambda value: json.dumps(value).encode()
    ha["homeassistant.helpers.json"].json_fragment = bytes
    api = ha["homeassistant.components.websocket_api"]
    api.websocket_command = lambda schema: same
    api.async_response = same
    api.event_message = lambda msg_id, event: {"id": msg_id, "event": event}
    api.ERR_UNAUTHORIZED = "unauthorized"
    ha["homeassistant.components"].websocket_api = api
    sys.modules.update(ha)


_stand_in_for_home_assistant()
sys.path.insert(0, str(ROOT / "custom_components"))
integration = importlib.import_module("volumio_ws")
art_proxy = importlib.import_module("volumio_ws.art_proxy")
coordinator_module = importlib.import_module("volumio_ws.coordinator")
media_player = importlib.import_module("volumio_ws.media_player")
transport = importlib.import_module("volumio_ws.transport")
upstream = importlib.import_module("volumio_ws.upstream")
ws_api = importlib.import_module("volumio_ws.ws_api")

DOMAIN = "volumio_ws"


def fake_hass(session=None):
    return types.SimpleNamespace(
        session=session,
        data={},
        loop=asyncio.get_running_loop(),
        async_create_background_task=lambda coro, name: asyncio.create_task(coro, name=name),
    )


class Player(Server):
    async def asyncSetUp(self) -> None:
        await super().asyncSetUp()
        self.hass = fake_hass(self.session)
        self.player = coordinator_module.VolumioWebSocketCoordinator(self.hass, "127.0.0.1", self.port, "Den")
        self.hass.data[DOMAIN] = {"entry1": self.player}


class ArtView(Player):
    async def get(self, path: str) -> web.Response:
        query = {"entry": "entry1", "path": base64.urlsafe_b64encode(path.encode()).decode().rstrip("=")}
        return await art_proxy.VolumioArtProxyView(self.hass).get(types.SimpleNamespace(query=query))

    async def test_a_picture_is_served_so_that_it_can_run_nothing(self):
        for body, declared, kind in ((JPEG, "text/html", "image/jpeg"), (SVG, "image/svg+xml", "image/svg+xml")):
            self.reply = lambda r: web.Response(body=body, content_type=declared)
            resp = await self.get("/albumart?sourceicon=x")
            self.assertEqual((resp.status, resp.body, resp.content_type), (200, body, kind))
            policy = resp.headers["Content-Security-Policy"].split("; ")
            self.assertIn("sandbox", policy)
            self.assertIn("default-src 'none'", policy)
            self.assertEqual(resp.headers["X-Content-Type-Options"], "nosniff")
            self.assertEqual(resp.headers["Cache-Control"], "private, max-age=86400")

    async def test_what_is_not_a_picture_is_not_passed_on(self):
        self.reply = lambda r: web.Response(text="<html>", content_type="text/html")
        resp = await self.get("/albumart?x")
        self.assertEqual((resp.status, resp.body), (502, None))

    async def test_size_redirect_and_status(self):
        with mock.patch.object(upstream, "MAX_PICTURE", 50):
            self.assertEqual((await self.get("/albumart")).status, 502)
        self.paths.clear()
        self.reply = lambda r: web.Response(status=302, headers={"Location": "/other"})
        self.assertEqual((await self.get("/albumart")).status, 502)
        self.assertEqual(self.paths, ["/albumart"])
        self.reply = lambda r: web.Response(status=404)
        self.assertEqual((await self.get("/albumart")).status, 404)

    async def test_only_the_players_art_path(self):
        self.assertEqual((await self.get("/api/v1/getState")).status, 403)
        self.assertEqual(self.paths, [])


class MediaImage(Player):
    def showing(self, albumart):
        self.player._state = {"albumart": albumart}
        entity = object.__new__(media_player.VolumioMediaPlayer)
        entity.coordinator = self.player
        return entity

    async def test_the_players_art(self):
        entity = self.showing("/albumart?web=a/b/extralarge")
        self.assertEqual(entity.media_image_url, f"{self.base}/albumart?web=a/b/extralarge")
        self.assertEqual(await entity.async_get_media_image(), (JPEG, "image/jpeg"))

    async def test_a_public_logo_goes_through_the_public_fetch(self):
        entity = self.showing("http://logos.example.com/a.png")
        self.assertEqual(entity.media_image_url, "https://logos.example.com/a.png")
        fetched = mock.AsyncMock(return_value=(JPEG, "image/jpeg"))
        with mock.patch.object(coordinator_module, "fetch_public_picture", fetched):
            self.assertEqual(await entity.async_get_media_image(), (JPEG, "image/jpeg"))
        fetched.assert_awaited_once_with("https://logos.example.com/a.png", player=self.base)

    async def test_nothing_else_is_fetched(self):
        for albumart in (f"http://localhost:{self.port}/x", "https://10.0.0.1/x", None, 7):
            entity = self.showing(albumart)
            self.assertIsNone(entity.media_image_url)
            self.assertEqual(await entity.async_get_media_image(), (None, None))
        self.assertEqual(self.paths, [])

    async def test_an_svg_or_a_page_is_no_picture_here(self):
        for body, declared in ((SVG, "image/svg+xml"), (b"<html>", "text/html")):
            self.reply = lambda r: web.Response(body=body, content_type=declared)
            self.assertEqual(await self.showing("/albumart").async_get_media_image(), (None, None))


class PlayerReplies(Player):
    async def test_the_socket_is_opened_on_the_player_only(self):
        """A redirect is not followed, by the live connection or by the setup dialog's check."""
        self.reply = lambda r: web.Response(status=302, headers={"Location": "/elsewhere"})
        with self.assertRaises(aiohttp.ClientError):
            await self.player.async_connect()
        self.assertFalse(await transport.async_test_connect(self.hass, "127.0.0.1", self.port))
        self.assertEqual(self.paths, ["/socket.io/", "/socket.io/"])

    async def test_sources_that_are_not_sources(self):
        good = {"name": "Music Library", "plugin_name": "mpd"}
        for sources in ([7, good, None, {"plugin_name": "x"}, {"name": ["x"]}], [good]):
            try:
                self.player._on_push_browse_sources(sources)
            except Exception:  # the transport logs it and goes on
                pass
            self.assertEqual(self.player.browse_source_names, ["Music Library"])
            self.assertEqual(self.player.source_name_for_service("mpd"), "Music Library")
        self.player._on_push_browse_sources("x")
        self.assertEqual(self.player.source_name_for_service("mpd"), "mpd")

    async def test_metadata(self):
        async def echo(request):
            return web.json_response({"success": True, "got": await request.json()})

        self.reply = echo
        self.assertEqual(
            await self.player.async_plugin_endpoint("metavolumio", {"mode": "x"}),
            {"success": True, "got": {"endpoint": "metavolumio", "data": {"mode": "x"}}},
        )

    async def test_metadata_is_not_posted_anywhere_else(self):
        self.reply = lambda r: web.Response(status=307, headers={"Location": "/other"})
        self.assertEqual(
            await self.player.async_plugin_endpoint("metavolumio", {}), {"success": False, "error": "HTTP 307"}
        )
        self.assertEqual(self.paths, ["/api/v1/pluginEndpoint"])

    async def test_metadata_size(self):
        self.reply = lambda r: web.json_response({"value": "x" * 100})
        with mock.patch.object(upstream, "MAX_JSON", 50):
            self.assertEqual(
                await self.player.async_plugin_endpoint("metavolumio", {}),
                {"success": False, "error": "reply too large"},
            )

    async def test_system_version(self):
        async def version(payload):
            self.reply = lambda r: web.json_response(payload)
            return await integration._fetch_system_version(self.hass, "127.0.0.1", self.port)

        self.assertEqual(await version({"systemversion": "3.912", "hardware": "pi"}), "3.912")
        for payload in ({}, [], "3.912", {"systemversion": ""}, {"systemversion": "9" * 65}, {"systemversion": {"a": 1}}):
            self.assertIsNone(await version(payload), payload)
        with mock.patch.object(upstream, "MAX_JSON", 50):
            self.assertIsNone(await version({"systemversion": "3.912", "pad": "x" * 100}))


class Transport(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self) -> None:
        self.transport = transport.EIO3Transport(fake_hass(), "player.invalid", 3000)

    def timers(self, packet: str) -> tuple:
        self.transport._parse_open_packet(packet)
        return self.transport._ping_interval_ms, self.transport._ping_timeout_ms

    async def test_timers_are_finite_and_in_range_or_the_defaults(self):
        self.assertEqual(self.timers('0{"sid":"x","pingInterval":20000,"pingTimeout":4000}'), (20000, 4000))
        for value in ("NaN", "Infinity", "-Infinity", "0", "-1", "999", "1e999", "300001", "true", "null", '"9000"', "[]", "{}"):
            self.assertEqual(self.timers(f'0{{"pingInterval":{value},"pingTimeout":{value}}}'), (25000, 5000), value)
        self.assertEqual(self.timers('0{"pingInterval":1' + "0" * 400 + "}"), (25000, 5000))
        for packet in ("0", "0[]", "0null", "0{", "0" + "[" * 200_000):
            self.assertEqual(self.timers(packet), (25000, 5000), packet[:9])

    async def test_an_event_without_a_name_is_skipped(self):
        for payload in ("[[1],2]", "[{},2]", "[null]", "[]", "{}"):
            self.transport._handle_raw_message("42" + payload)

    async def test_one_pong_at_a_time_and_none_left_after_disconnect(self):
        sent = []
        gate = asyncio.Event()

        class Socket:
            closed = False

            async def send_str(self, text):
                sent.append(text)
                await gate.wait()

            async def close(self):
                self.closed = True

        self.transport._ws = Socket()
        before = asyncio.all_tasks()
        for _ in range(500):
            self.transport._handle_raw_message("2")
        await asyncio.sleep(0)
        self.assertEqual(len(asyncio.all_tasks() - before), 1)
        self.assertEqual(sent, ["3"])
        gate.set()
        await self.transport._pong_task
        self.transport._handle_raw_message("2")
        await asyncio.sleep(0)
        self.assertEqual(sent, ["3", "3"], "the next ping is answered again")
        gate.clear()
        self.transport._pong_task.cancel()
        self.transport._pong_task = None
        self.transport._handle_raw_message("2")
        await asyncio.sleep(0)
        await self.transport.disconnect()
        self.assertEqual(asyncio.all_tasks() - before, set())


class Connection:
    """`may_read`: the entities the user may read, None = all."""

    def __init__(self, may_read=None):
        self.subscriptions, self.events, self.errors, self.result = {}, [], [], None
        self.user = types.SimpleNamespace(permissions=types.SimpleNamespace(
            access_all_entities=lambda key: may_read is None,
            check_entity=lambda entity_id, key: may_read is None or entity_id in may_read,
        ))

    def send_result(self, msg_id, result=None):
        self.result = result

    def send_error(self, msg_id, code, message):
        self.errors.append((msg_id, code))

    def send_message(self, message):
        self.events.append(message)


class QueueSubscriptions(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self) -> None:
        self.hass = fake_hass()
        self.player = coordinator_module.VolumioWebSocketCoordinator(self.hass, "player.invalid", 3000, "Den")
        self.hass.data[DOMAIN] = {"entry1": self.player}
        self.next_id = 0

    async def subscribe(self, connection: Connection) -> int:
        self.next_id += 1
        msg = {"id": self.next_id, "type": "volumio_ws/subscribe_queue", "config_entry_id": "entry1"}
        await ws_api.ws_subscribe_queue(self.hass, connection, msg)
        return self.next_id

    async def test_only_players_the_user_may_read(self):
        entities = {"entry1": ["sensor.a", "media_player.a"], "entry2": ["media_player.b"], "entry3": []}
        self.hass.config_entries = types.SimpleNamespace(async_entries=lambda domain: [
            types.SimpleNamespace(entry_id=e, title=e, data={}) for e in entities
        ])
        registry = types.SimpleNamespace(
            async_get=lambda hass: None,
            async_entries_for_config_entry=lambda reg, entry_id: [
                types.SimpleNamespace(entity_id=e, domain=e.split(".")[0]) for e in entities[entry_id]
            ],
        )
        with mock.patch.object(ws_api, "er", registry):
            for may_read, listed in ((None, ["entry1", "entry2", "entry3"]), (["media_player.b"], ["entry2"]), ([], [])):
                user = Connection(may_read)
                await ws_api.ws_list_devices(self.hass, user, {"id": 1})
                self.assertEqual([d["config_entry_id"] for d in user.result["devices"]], listed)
            denied, allowed = Connection(["media_player.b"]), Connection(["media_player.a"])
            refused = await self.subscribe(denied)
            self.assertEqual((denied.errors, denied.events), ([(refused, "unauthorized")], []))
            self.assertEqual(self.player.queue_listener_count(), 0)
            await self.subscribe(allowed)
            self.assertEqual(len(allowed.events), 1)

    async def test_a_connection_holds_a_few(self):
        tab, other = Connection(), Connection()
        ids = [await self.subscribe(tab) for _ in range(ws_api.MAX_QUEUE_SUBSCRIPTIONS_PER_CONNECTION)]
        self.assertEqual(tab.errors, [])
        refused = await self.subscribe(tab)
        self.assertEqual(tab.errors, [(refused, "too_many_subscriptions")])
        self.assertNotIn(refused, tab.subscriptions)
        await self.subscribe(other)
        self.assertEqual(other.errors, [])
        tab.subscriptions.pop(ids[0])()  # the panel navigated away
        await self.subscribe(tab)
        self.assertEqual(len(tab.errors), 1)

    async def test_a_player_serves_a_limited_number(self):
        for _ in range(ws_api.MAX_QUEUE_SUBSCRIPTIONS):
            await self.subscribe(Connection())
        late = Connection()
        await self.subscribe(late)
        self.assertEqual(late.errors, [(self.next_id, "too_many_subscriptions")])
        self.assertEqual(late.events, [])

    async def test_the_queue_is_serialized_once_per_change(self):
        tabs = [Connection() for _ in range(10)]
        for tab in tabs:
            await self.subscribe(tab)
        with mock.patch.object(coordinator_module, "json_bytes", wraps=coordinator_module.json_bytes) as serialize:
            for queue in ([{"uri": "a"}], [{"uri": "b"}, {"uri": "c"}]):
                self.player._on_push_queue(queue)
                await asyncio.sleep(0)
                for tab in tabs:
                    self.assertEqual(json.loads(tab.events[-1]["event"]["queue"]), queue)
            self.assertEqual(serialize.call_count, 2)


if __name__ == "__main__":
    unittest.main()
