"""WebSocket coordinator for Volumio integration."""

from __future__ import annotations

import asyncio
import logging
from collections import deque
from typing import Any, Callable
from urllib.parse import quote

import aiohttp
from homeassistant.core import HomeAssistant, callback
from homeassistant.helpers.aiohttp_client import async_get_clientsession
from homeassistant.helpers.json import json_bytes, json_fragment

from .const import (
    DOMAIN,
    WS_GET_STATE,
    WS_GET_BROWSE_SOURCES,
    WS_GET_QUEUE,
    WS_ADD_TO_QUEUE,
    WS_REMOVE_FROM_QUEUE,
    WS_CALL_METHOD,
    WS_CLEAR_QUEUE,
    WS_MOVE_QUEUE,
    WS_PLAY,
    WS_REPLACE_AND_PLAY,
    WS_LIST_PLAYLIST,
    WS_CREATE_PLAYLIST,
    WS_DELETE_PLAYLIST,
    WS_ADD_TO_PLAYLIST,
    WS_REMOVE_FROM_PLAYLIST,
    WS_PLAY_PLAYLIST,
    WS_ENQUEUE,
    WS_SAVE_QUEUE_TO_PLAYLIST,
    WS_ADD_TO_FAVOURITES,
    WS_REMOVE_FROM_FAVOURITES,
    WS_GET_COLLECTION_STATS,
    WS_MUSIC_EVENTS,
    WS_BROWSE_LIBRARY,
    WS_PLAY_EVENTS,
    WS_PUSH_COLLECTION_STATS,
    WS_PUSH_STATE,
    WS_PUSH_QUEUE,
    WS_PUSH_BROWSE_LIBRARY,
    WS_PUSH_BROWSE_SOURCES,
    WS_PUSH_LIST_PLAYLIST,
    WS_PUSH_MULTI_ROOM,
    WS_STOP,
)
from .transport import EIO3Transport
from .upstream import (
    UpstreamError,
    fetch_json,
    fetch_picture,
    fetch_public_picture,
    picture_source,
)

_LOGGER = logging.getLogger(__name__)

# Is Volumio's MPD plugin up (see _watch_start)? Seconds.
START_ASK = 1.0  # "not yet": asked again after this
START_SILENT = 21.0  # no answer: this Volumio can't say; requests aren't held any longer
START_WAIT = 30.0  # a request waits this long at most; it is then not sent

LIST_ANSWER = 60.0  # browse / search: Volumio waits for its slowest source
MAX_SEARCH = 4 * 1024 * 1024  # bytes of a search answer; as much as a socket message may have


class VolumioWebSocketCoordinator:
    """Manage WebSocket connection to a Volumio device."""

    def __init__(
        self,
        hass: HomeAssistant,
        host: str,
        port: int,
        name: str,
    ) -> None:
        """Initialize the coordinator."""
        self.hass = hass
        self.host = host
        self.port = port
        self.name = name
        self.base_url = f"http://{host}:{port}"

        self._transport = EIO3Transport(hass, host, port)
        self._state: dict[str, Any] = {}
        self._queue: list[dict[str, Any]] = []
        self._queue_fragment: json_fragment | None = None
        self._playlists: list[str] = []
        self._browse_sources: list[dict[str, Any]] = []
        self._multiroom_devices: list[dict[str, Any]] = []

        # Device metadata (populated during setup, not runtime)
        self.sw_version: str | None = None

        # Listeners
        self._state_listeners: list[Callable[[], None]] = []
        self._queue_listeners: list[tuple[Callable[[], None], Any]] = []

        # Response futures for request/reply pattern.
        # Multiple concurrent calls with the same response_key are queued
        # FIFO; pushes are matched to waiting futures in send order. The
        # browseLibrary key is split into "browseLibrary:search" and
        # "browseLibrary:browse" buckets, routed by content (see
        # _on_push_browse_library).
        self._pending_responses: dict[str, "deque[asyncio.Future]"] = {}

        # See async_browse.
        self._browse_ref = 0
        self._browse_waiting: dict[str, asyncio.Future] = {}
        self._ref_seen = False  # this Volumio returns it
        self._searches: set[asyncio.Task] = set()

        # This connection: True once WS_MUSIC_EVENTS may be sent, False when
        # it ended before that.
        self._started: asyncio.Future[bool] | None = None
        self._start_answer: asyncio.Future[Any] | None = None
        self._start_task: asyncio.Task | None = None
        self._play_seq = 0  # WS_PLAY_EVENTS so far

        # Register event handlers on transport
        self._register_handlers()

    def _register_handlers(self) -> None:
        """Register Socket.IO event handlers on the transport."""
        self._transport.on_connect(self._on_connect)
        self._transport.on_disconnect(self._on_disconnect)

        self._transport.on(WS_PUSH_STATE, self._on_push_state)
        self._transport.on(WS_PUSH_QUEUE, self._on_push_queue)
        self._transport.on(WS_PUSH_LIST_PLAYLIST, self._on_push_playlists)
        self._transport.on(WS_PUSH_BROWSE_SOURCES, self._on_push_browse_sources)
        self._transport.on(WS_PUSH_MULTI_ROOM, self._on_push_multiroom)
        self._transport.on(WS_PUSH_BROWSE_LIBRARY, self._on_push_browse_library)
        self._transport.on("pushMethod", self._on_push_method)
        self._transport.on(WS_PUSH_COLLECTION_STATS, self._on_push_collection_stats)

    # ── Transport event handlers ─────────────────────────────────────

    async def _on_connect(self) -> None:
        """Handle transport connection established."""
        _LOGGER.info("Connected to Volumio at %s", self.base_url)
        # Request initial state and browse sources
        await self._transport.emit(WS_GET_STATE)
        await self._transport.emit(WS_GET_BROWSE_SOURCES)
        # A new connection may be a Volumio that was just restarted
        self._end_start()
        self._started = self.hass.loop.create_future()
        self._start_task = self.hass.async_create_background_task(
            self._watch_start(self._started), "volumio_ws_start"
        )

    async def _watch_start(self, started: asyncio.Future[bool]) -> None:
        """Resolve `started` once Volumio's MPD plugin is up.

        getMyCollectionStats is the one question about MPD that is safe at any
        time: Volumio answers "" until its MPD connection is up, then counts.
        No answer means a Volumio that can't say, unless it already said "".
        """
        said_no = False
        while True:
            self._start_answer = self.hass.loop.create_future()
            if not await self._transport.emit(WS_GET_COLLECTION_STATS):
                return
            try:
                answer = await asyncio.wait_for(self._start_answer, START_SILENT)
            except asyncio.TimeoutError:
                if said_no:
                    continue
                break
            if answer != "":
                break
            said_no = True
            await asyncio.sleep(START_ASK)
        if not started.done():
            started.set_result(True)

    def _on_push_collection_stats(self, data: Any) -> None:
        """Handle pushMyCollectionStats event."""
        if self._start_answer and not self._start_answer.done():
            self._start_answer.set_result(data)

    def _end_start(self) -> None:
        """The connection is gone: requests held for it are not sent."""
        if self._start_task:
            self._start_task.cancel()
            self._start_task = None
        if self._started and not self._started.done():
            self._started.set_result(False)
        self._started = None

    async def _await_started(self) -> bool:
        """Wait until WS_MUSIC_EVENTS may be sent; False if that doesn't come."""
        started = self._started
        if started is None:
            return False
        try:
            ready = await asyncio.wait_for(asyncio.shield(started), START_WAIT)
        except asyncio.TimeoutError:
            return False
        return ready and self._started is started  # the connection may be gone by now

    def _end_requests(self) -> None:
        """The connection is gone: what was asked on it is never answered."""
        self._end_start()
        for key in list(self._pending_responses):
            while key in self._pending_responses:
                self._resolve_pending(key, None)
        for future in self._browse_waiting.values():
            if not future.done():
                future.set_result(None)

    def _on_disconnect(self) -> None:
        """Handle transport connection lost."""
        self._end_requests()
        _LOGGER.warning("Disconnected from Volumio at %s", self.base_url)
        self._notify_state_listeners()

    def _on_push_state(self, data: dict[str, Any]) -> None:
        """Handle pushState event."""
        _LOGGER.debug("Received pushState: %s", data.get("title", "") if isinstance(data, dict) else "")
        self._state = data if isinstance(data, dict) else {}
        self.hass.loop.call_soon_threadsafe(self._notify_state_listeners)

    def _on_push_queue(self, data: Any) -> None:
        """Handle pushQueue event."""
        _LOGGER.debug(
            "Received pushQueue: %d items",
            len(data) if isinstance(data, list) else 0,
        )
        self._queue = data if isinstance(data, list) else []
        self._queue_fragment = None
        # Resolve oldest pending future awaiting getQueue (FIFO)
        self._resolve_pending("getQueue", self._queue)
        self.hass.loop.call_soon_threadsafe(self._notify_queue_listeners)

    def _on_push_playlists(self, data: Any) -> None:
        """Handle pushListPlaylist event."""
        self._playlists = data if isinstance(data, list) else []
        # Resolve oldest pending future awaiting listPlaylist (FIFO)
        self._resolve_pending("listPlaylist", self._playlists)

    def _on_push_browse_sources(self, data: Any) -> None:
        """Handle pushBrowseSources event. Every state update reads this list."""
        self._browse_sources = [
            source
            for source in (data if isinstance(data, list) else [])
            if isinstance(source, dict) and isinstance(source.get("name"), str)
        ]
        _LOGGER.debug(
            "Received pushBrowseSources: %d items: %s",
            len(self._browse_sources),
            [s["name"] for s in self._browse_sources],
        )
        # Resolve oldest pending future awaiting getBrowseSources (FIFO)
        self._resolve_pending("getBrowseSources", self._browse_sources)
        self.hass.loop.call_soon_threadsafe(self._notify_state_listeners)

    def _on_push_multiroom(self, data: Any) -> None:
        """Handle pushMultiRoomDevices event."""
        self._multiroom_devices = (
            data.get("list", []) if isinstance(data, dict) else []
        )

    def _on_push_browse_library(self, data: Any) -> None:
        """Handle browse library response for request/reply pattern.

        The answer carries the request's ref (see async_browse). Volumio
        also sends lists nobody asked for, without one (after a favourite or
        a playlist song was removed). A list it can't open gets no answer,
        only an error message to every client that doesn't say which list:
        that request ends at LIST_ANSWER.
        """
        ref = data.pop("ref", None) if isinstance(data, dict) else None
        if ref is not None:
            self._ref_seen = True
        elif not self._ref_seen:  # a Volumio that doesn't return it: the oldest
            ref = next(iter(self._browse_waiting), None)
        future = self._browse_waiting.get(ref)
        if future and not future.done():
            future.set_result(data)

    def _on_push_method(self, data: Any) -> None:
        """Handle callMethod response."""
        # Resolve oldest pending future awaiting callMethod (FIFO)
        self._resolve_pending("callMethod", data)

    def _resolve_pending(self, key: str, value: Any) -> None:
        """Resolve the oldest pending future for `key` with `value`.

        FIFO ordering: when multiple emit_and_wait calls share a key,
        responses are matched to waiters in send order. Cancelled or
        already-resolved futures are skipped (they may sit in the deque
        between a timeout firing and the timeout handler running). The
        deque entry is removed once empty so the dict stays bounded.
        """
        queue = self._pending_responses.get(key)
        if not queue:
            return
        while queue:
            future = queue.popleft()
            if not future.done():
                future.set_result(value)
                break
        if not queue:
            self._pending_responses.pop(key, None)

    # ── Public properties (unchanged) ────────────────────────────────

    @property
    def connected(self) -> bool:
        """Return True if connected to Volumio."""
        return self._transport.connected

    @property
    def state(self) -> dict[str, Any]:
        """Return the current player state."""
        return self._state

    @property
    def queue(self) -> list[dict[str, Any]]:
        """Return the current play queue."""
        return self._queue

    @property
    def queue_fragment(self) -> json_fragment:
        """The current play queue as JSON, serialized once for all subscribers."""
        if self._queue_fragment is None:
            self._queue_fragment = json_fragment(json_bytes(self._queue))
        return self._queue_fragment

    @property
    def playlists(self) -> list[str]:
        """Return available playlists."""
        return self._playlists

    @property
    def browse_sources(self) -> list[dict[str, Any]]:
        """Return the cached list of browse sources."""
        return self._browse_sources

    @property
    def browse_source_names(self) -> list[str]:
        """Return browse source names for source_list."""
        return [s.get("name", "") for s in self._browse_sources if s.get("name")]

    def source_name_for_service(self, service: str | None) -> str | None:
        """Map a Volumio service/plugin_name to its browse source display name.

        pushState reports 'service' as the plugin_name (e.g. 'qobuz', 'mpd').
        Browse sources have 'plugin_name' matching this value.
        Returns the human-friendly name (e.g. 'Qobuz', 'Music Library').
        """
        if not service:
            return None
        for source in self._browse_sources:
            if source.get("plugin_name") == service:
                return source.get("name")
        # Fallback: return raw service name if no match in browse sources
        return service

    def resolve_albumart(self, albumart: str | None) -> str | None:
        """Resolve relative albumart URLs to absolute."""
        if not albumart:
            return None
        if albumart.startswith("http"):
            return albumart
        return f"{self.base_url}{albumart}"

    def media_image_url(self) -> str | None:
        """Address of the current art, or None if it is not for HA to fetch."""
        return picture_source(self._state.get("albumart"), self.base_url)

    async def async_media_image(self) -> tuple[bytes, str] | tuple[None, None]:
        """Fetch the current art: (picture, media type), or (None, None)."""
        url = self.media_image_url()
        if url is None:
            return None, None
        try:
            if url.startswith(f"{self.base_url}/"):
                session = async_get_clientsession(self.hass)
                return await fetch_picture(session, url, player=self.base_url)
            return await fetch_public_picture(url, player=self.base_url)
        except UpstreamError as err:
            _LOGGER.debug("No art from %s: %s", url, err)
            return None, None

    # ── Listener management (unchanged) ──────────────────────────────

    def register_state_listener(
        self, listener: Callable[[], None]
    ) -> Callable[[], None]:
        """Register a callback for state changes. Returns unregister function."""
        self._state_listeners.append(listener)

        def unregister():
            self._state_listeners.remove(listener)

        return unregister

    def register_queue_listener(
        self, listener: Callable[[], None], owner: Any
    ) -> Callable[[], None]:
        """Register a callback for queue changes, held by `owner`."""
        entry = (listener, owner)
        self._queue_listeners.append(entry)

        def unregister():
            self._queue_listeners.remove(entry)

        return unregister

    def queue_listener_count(self, owner: Any = None) -> int:
        """Number of queue listeners, of one owner if given."""
        return sum(
            1 for _, held_by in self._queue_listeners
            if owner is None or held_by is owner
        )

    def _notify_state_listeners(self) -> None:
        """Notify all state listeners."""
        for listener in self._state_listeners:
            try:
                listener()
            except Exception:
                _LOGGER.exception("Error in state listener")

    def _notify_queue_listeners(self) -> None:
        """Notify all queue listeners."""
        for listener, _ in self._queue_listeners:
            try:
                listener()
            except Exception:
                _LOGGER.exception("Error in queue listener")

    # ── Connection lifecycle (unchanged signatures) ───────────────────

    async def async_connect(self) -> None:
        """Establish WebSocket connection to Volumio."""
        try:
            await self._transport.connect()
        except Exception as err:
            _LOGGER.error(
                "Failed to connect to Volumio at %s: %s", self.base_url, err
            )
            raise

    async def async_disconnect(self) -> None:
        """Disconnect from Volumio. Open requests end without an answer."""
        self._end_requests()
        for search in self._searches:
            search.cancel()
        await self._transport.disconnect()

    # ── Emit methods (signatures: emit returns bool) ──────────────────

    async def async_emit(self, event: str, data: Any = None) -> bool:
        """Emit an event to Volumio.

        WS_MUSIC_EVENTS wait while Volumio is still starting. Of those that
        play something only the newest is then sent, and none after a stop.

        Returns:
            True if sent, False if the transport is disconnected or the
            send failed. Mutation methods use this to surface failures to
            callers rather than silently dropping commands.
        """
        if event == WS_STOP:
            self._play_seq += 1
        if event in WS_MUSIC_EVENTS and not (self._started and self._started.done()):
            self._play_seq += event in WS_PLAY_EVENTS
            play = self._play_seq
            if not await self._await_started():
                _LOGGER.warning("Not sent, Volumio isn't ready: %s", event)
                return False
            if event in WS_PLAY_EVENTS and play != self._play_seq:
                return False
        return await self._transport.emit(event, data)

    async def async_emit_and_wait(
        self,
        event: str,
        data: Any = None,
        response_key: str | None = None,
        timeout: float = 10.0,
    ) -> Any:
        """Emit an event and wait for the corresponding push response.

        Multiple concurrent calls sharing a response_key are queued FIFO;
        push handlers resolve the oldest waiter. Returns None on
        disconnect, send failure, or timeout — callers should fall back
        to cached state where appropriate.
        """
        # Fail fast if not connected — don't wait the full timeout.
        if not self._transport.connected:
            _LOGGER.warning(
                "Cannot emit %s and wait for %s: not connected",
                event, response_key or event,
            )
            return None

        key = response_key or event
        future: asyncio.Future = self.hass.loop.create_future()
        queue = self._pending_responses.setdefault(key, deque())
        queue.append(future)

        sent = await self.async_emit(event, data)
        if not sent:
            # Transport refused to send — roll back the pending future.
            self._discard_pending(key, future)
            return None

        try:
            return await asyncio.wait_for(future, timeout=timeout)
        except asyncio.TimeoutError:
            # Remove THIS future (FIFO order may have other live waiters).
            self._discard_pending(key, future)
            _LOGGER.warning("Timeout waiting for response to %s", event)
            return None

    def _discard_pending(
        self, key: str, future: asyncio.Future
    ) -> None:
        """Remove a specific pending future (rollback / timeout cleanup)."""
        queue = self._pending_responses.get(key)
        if not queue:
            return
        try:
            queue.remove(future)
        except ValueError:
            # Already resolved/removed by a push handler; nothing to do.
            pass
        if not queue:
            self._pending_responses.pop(key, None)

    # ── High-level methods (unchanged signatures) ─────────────────────

    async def async_browse(self, uri: str = "") -> dict[str, Any] | None:
        """Browse library at the given URI. None when no answer came.

        Volumio returns `ref`, so answers can come late and in any order.
        """
        self._browse_ref += 1
        ref = str(self._browse_ref)
        future = self._browse_waiting[ref] = self.hass.loop.create_future()
        try:
            data = {"uri": uri, "ref": ref}
            if not await self.async_emit(WS_BROWSE_LIBRARY, data):
                return None
            return await asyncio.wait_for(future, LIST_ANSWER)
        except asyncio.TimeoutError:
            _LOGGER.warning("Timeout waiting for the list at %s", uri)
            return None
        finally:
            del self._browse_waiting[ref]

    async def async_get_browse_sources(self) -> list[dict[str, Any]]:
        """Get top-level browse sources from Volumio.

        Returns the list of sources (Qobuz, local library, etc.).
        """
        result = await self.async_emit_and_wait(
            WS_GET_BROWSE_SOURCES,
            response_key="getBrowseSources",
        )
        if result is None:
            _LOGGER.warning(
                "No response from getBrowseSources, using cached data"
            )
            return self._browse_sources
        return result

    async def async_search(self, query: str) -> dict[str, Any] | None:
        """Search the library. None when no answer came.

        Over REST: the same search, but on the socket the answers don't say
        which request they belong to, and all users share it.
        """
        if not await self._await_started():
            return None
        value = quote(quote(query, safe=""), safe="")  # Volumio decodes it twice
        search = self.hass.loop.create_task(
            fetch_json(
                async_get_clientsession(self.hass),
                f"{self.base_url}/api/v1/search?query={value}",
                MAX_SEARCH,
                player=self.base_url,
                timeout=aiohttp.ClientTimeout(total=LIST_ANSWER),
            )
        )
        self._searches.add(search)
        try:
            await asyncio.wait({search})
            if search.cancelled():  # async_disconnect
                return None
            result = search.result()
        except UpstreamError as err:
            _LOGGER.warning("Search failed: %s", err)
            return None
        finally:
            self._searches.discard(search)
            search.cancel()  # the caller was cancelled
        return result if isinstance(result, dict) and "navigation" in result else None

    # ── Queue methods ─────────────────────────────────────────────────

    async def async_get_queue(self) -> list[dict[str, Any]]:
        """Get the current play queue from Volumio.

        Emits getQueue, waits for pushQueue response.
        Returns the queue item list.
        """
        result = await self.async_emit_and_wait(
            WS_GET_QUEUE,
            response_key="getQueue",
        )
        if result is None:
            _LOGGER.warning(
                "No response from getQueue, using cached data"
            )
            return self._queue
        return result

    async def async_add_to_queue(self, item: dict[str, Any]) -> dict[str, Any]:
        """Add a track to the play queue.

        Args:
            item: Track data dict. Expected keys (needs verification):
                  uri (required), title, service, album, artist, albumart

        Returns:
            Acknowledgment dict. Caller should use async_get_queue()
            to get the updated queue.
        """
        sent = await self.async_emit(WS_ADD_TO_QUEUE, item)
        if not sent:
            return {"success": False, "command": "addToQueue", "error": "not_connected"}
        return {"success": True, "command": "addToQueue"}

    async def async_remove_from_queue(self, index: int) -> dict[str, Any]:
        """Remove a track from the play queue by position.

        Args:
            index: Zero-based position in the queue.
                   Payload shape needs verification — may be
                   {value: index} or {index: N}.

        Returns:
            Acknowledgment dict.
        """
        sent = await self.async_emit(WS_REMOVE_FROM_QUEUE, {"value": index})
        if not sent:
            return {"success": False, "command": "removeFromQueue", "error": "not_connected"}
        return {"success": True, "command": "removeFromQueue"}

    async def async_move_queue(
        self, from_index: int, to_index: int
    ) -> dict[str, Any]:
        """Move a queue item from one position to another.

        Args:
            from_index: Current position (zero-based).
            to_index: Target position (zero-based).
            Payload shape needs verification.

        Returns:
            Acknowledgment dict.
        """
        sent = await self.async_emit(
            WS_MOVE_QUEUE, {"from": from_index, "to": to_index}
        )
        if not sent:
            return {"success": False, "command": "moveQueue", "error": "not_connected"}
        return {"success": True, "command": "moveQueue"}

    async def async_clear_queue(self) -> dict[str, Any]:
        """Clear the entire play queue.

        Returns:
            Acknowledgment dict.
        """
        sent = await self.async_emit(WS_CLEAR_QUEUE)
        if not sent:
            return {"success": False, "command": "clearQueue", "error": "not_connected"}
        return {"success": True, "command": "clearQueue"}

    async def async_call_method(
        self,
        method_type: str,
        endpoint: str,
        method: str,
        data: Any = None,
    ) -> dict[str, Any]:
        """Invoke a Volumio controller/plugin method over Socket.IO.

        Fire-and-forget mirror of VolumioAdapter.callMethod. Many controller
        methods do not reply on the pushMethod channel (e.g. appearance
        setVolumio3UI answers with pushToastMessage + reloadUi, never
        pushMethod), so this does not await a response. An await-capable
        variant is a separate, gated contract item and is intentionally not
        built here.

        Wire shape (captured from Volumio's own frontend):
            ["callMethod", { "type", "endpoint", "method", "data" }]

        Args:
            method_type: "controller" or "plugin" (varies by target).
            endpoint: e.g. "miscellanea/appearance".
            method: e.g. "setVolumio3UI".
            data: Optional method-specific payload.

        Returns:
            Acknowledgment dict.
        """
        payload: dict[str, Any] = {
            "type": method_type,
            "endpoint": endpoint,
            "method": method,
        }
        if data is not None:
            payload["data"] = data
        sent = await self.async_emit(WS_CALL_METHOD, payload)
        if not sent:
            return {"success": False, "command": "callMethod", "error": "not_connected"}
        return {"success": True, "command": "callMethod"}

    async def async_play_index(self, index: int) -> dict[str, Any]:
        """Play the track at a specific queue position.

        Args:
            index: Zero-based position in the queue.

        Returns:
            Acknowledgment dict.
        """
        sent = await self.async_emit(WS_PLAY, {"value": index})
        if not sent:
            return {"success": False, "command": "play", "error": "not_connected"}
        return {"success": True, "command": "play"}

    async def async_replace_and_play(
        self, item: dict[str, Any]
    ) -> dict[str, Any]:
        """Atomically clear the queue, add item(s), and start playback.

        Uses Volumio's native replaceAndPlay WS event which handles
        the clear → add → play sequence server-side, avoiding the race
        condition that occurs when these are sent as separate events.

        Args:
            item: Track/album data dict. Expected keys:
                  uri (required), service, title, artist, album, albumart, type

        Returns:
            Acknowledgment dict.
        """
        sent = await self.async_emit(WS_REPLACE_AND_PLAY, item)
        if not sent:
            return {"success": False, "command": "replaceAndPlay", "error": "not_connected"}
        return {"success": True, "command": "replaceAndPlay"}

    # ── Playlist methods ──────────────────────────────────────────────

    async def async_list_playlists(self) -> list[str]:
        """Get the list of saved playlists from Volumio.

        Emits listPlaylist, waits for pushListPlaylist response.
        Returns a list of playlist name strings.
        """
        result = await self.async_emit_and_wait(
            WS_LIST_PLAYLIST,
            response_key="listPlaylist",
        )
        if result is None:
            _LOGGER.warning(
                "No response from listPlaylist, using cached data"
            )
            return self._playlists
        return result

    async def async_create_playlist(self, name: str) -> dict[str, Any]:
        """Create a new playlist.

        Args:
            name: Name for the new playlist.

        Returns:
            Acknowledgment dict.
        """
        sent = await self.async_emit(WS_CREATE_PLAYLIST, {"name": name})
        if not sent:
            return {"success": False, "command": "createPlaylist", "error": "not_connected"}
        return {"success": True, "command": "createPlaylist"}

    async def async_delete_playlist(self, name: str) -> dict[str, Any]:
        """Delete a playlist.

        Args:
            name: Name of the playlist to delete.

        Returns:
            Acknowledgment dict.
        """
        sent = await self.async_emit(WS_DELETE_PLAYLIST, {"name": name})
        if not sent:
            return {"success": False, "command": "deletePlaylist", "error": "not_connected"}
        return {"success": True, "command": "deletePlaylist"}

    async def async_add_to_playlist(
        self, name: str, uri: str, service: str | None = None
    ) -> dict[str, Any]:
        """Add a track to a playlist.

        Args:
            name: Playlist name.
            uri: Track URI.
            service: Service/plugin name (e.g. 'mpd', 'qobuz').
                     Needs verification — may or may not be required.

        Returns:
            Acknowledgment dict.
        """
        payload: dict[str, Any] = {"name": name, "uri": uri}
        if service is not None:
            payload["service"] = service
        sent = await self.async_emit(WS_ADD_TO_PLAYLIST, payload)
        if not sent:
            return {"success": False, "command": "addToPlaylist", "error": "not_connected"}
        return {"success": True, "command": "addToPlaylist"}

    async def async_remove_from_playlist(
        self, name: str, uri: str, service: str | None = None
    ) -> dict[str, Any]:
        """Remove a track from a playlist.

        Args:
            name: Playlist name.
            uri: Track URI to remove.
            service: Service/plugin name. Needs verification.

        Returns:
            Acknowledgment dict.
        """
        payload: dict[str, Any] = {"name": name, "uri": uri}
        if service is not None:
            payload["service"] = service
        sent = await self.async_emit(WS_REMOVE_FROM_PLAYLIST, payload)
        if not sent:
            return {"success": False, "command": "removeFromPlaylist", "error": "not_connected"}
        return {"success": True, "command": "removeFromPlaylist"}

    async def async_play_playlist(self, name: str) -> dict[str, Any]:
        """Play a playlist (replaces current queue).

        Args:
            name: Playlist name.

        Returns:
            Acknowledgment dict.
        """
        sent = await self.async_emit(WS_PLAY_PLAYLIST, {"name": name})
        if not sent:
            return {"success": False, "command": "playPlaylist", "error": "not_connected"}
        return {"success": True, "command": "playPlaylist"}

    async def async_enqueue_playlist(self, name: str) -> dict[str, Any]:
        """Add all tracks from a playlist to the current queue.

        Args:
            name: Playlist name.

        Returns:
            Acknowledgment dict.
        """
        sent = await self.async_emit(WS_ENQUEUE, {"name": name})
        if not sent:
            return {"success": False, "command": "enqueue", "error": "not_connected"}
        return {"success": True, "command": "enqueue"}

    async def async_save_queue_to_playlist(self, name: str) -> dict[str, Any]:
        """Save the current play queue as a named playlist.

        Uses Volumio's native saveQueueToPlaylist command which reads the
        queue server-side and writes all tracks to the playlist atomically.

        Args:
            name: Name for the new playlist.

        Returns:
            Acknowledgment dict.
        """
        sent = await self.async_emit(WS_SAVE_QUEUE_TO_PLAYLIST, {"name": name})
        if not sent:
            return {"success": False, "command": "saveQueueToPlaylist", "error": "not_connected"}
        return {"success": True, "command": "saveQueueToPlaylist"}

    # ── Favorites methods ─────────────────────────────────────────────

    async def async_list_favourites(self) -> list[dict[str, Any]] | None:
        """List favourite tracks.

        Returns:
            List of favourite items (each typically has uri, title, service),
            None when no answer came.
        """
        result = await self.async_browse("favourites")
        if not isinstance(result, dict):
            return None
        nav = result.get("navigation") or {}
        lists = nav.get("lists") or []
        items: list[dict[str, Any]] = []
        for lst in lists:
            if isinstance(lst, dict) and isinstance(lst.get("items"), list):
                items.extend(lst["items"])
        return items

    async def async_add_to_favourites(
        self, item: dict[str, Any]
    ) -> dict[str, Any]:
        """Add a track to favourites.

        Args:
            item: Track data dict. Expected keys (needs verification):
                  uri (required), title, service

        Returns:
            Acknowledgment dict.
        """
        _LOGGER.debug("async_add_to_favourites called with: %s", item)
        sent = await self.async_emit(WS_ADD_TO_FAVOURITES, item)
        if not sent:
            return {"success": False, "command": "addToFavourites", "error": "not_connected"}
        return {"success": True, "command": "addToFavourites"}

    async def async_remove_from_favourites(
        self, item: dict[str, Any]
    ) -> dict[str, Any]:
        """Remove a track from favourites.

        Args:
            item: Track data dict. Expected keys (needs verification):
                  uri (required), service

        Returns:
            Acknowledgment dict.
        """
        _LOGGER.debug("async_remove_from_favourites called with: %s", item)
        sent = await self.async_emit(WS_REMOVE_FROM_FAVOURITES, item)
        if not sent:
            return {"success": False, "command": "removeFromFavourites", "error": "not_connected"}
        return {"success": True, "command": "removeFromFavourites"}

    # ── REST helpers ─────────────────────────────────────────

    async def async_plugin_endpoint(self, endpoint: str, data: dict) -> dict:
        """Proxy Volumio's POST /api/v1/pluginEndpoint REST call.

        Used by the panel to fetch artist bio, album story, album credits,
        and similar-artists data. Routed through HA's backend so the
        browser doesn't have to make HTTP calls from an HTTPS-served panel
        (mixed content blocked by browsers).

        Returns Volumio's raw JSON response on success, or
        {"success": False, "error": "..."} on failure.
        """
        try:
            return await fetch_json(
                async_get_clientsession(self.hass),
                f"{self.base_url}/api/v1/pluginEndpoint",
                player=self.base_url,
                method="POST",
                payload={"endpoint": endpoint, "data": data},
            )
        except UpstreamError as err:
            _LOGGER.warning("pluginEndpoint %s failed: %s", endpoint, err)
            return {"success": False, "error": str(err)}
