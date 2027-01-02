# LitGUI for Volumio

A beautiful, audiophile-grade alternative UI for Volumio, available two ways: as a **Home Assistant integration** that brings Volumio's full feature set into your Home Assistant sidebar, and as a **standalone Volumio plugin** that runs directly on your Volumio device. Both share the same polished player UI; pick whichever fits how you listen.

[![HACS Custom](https://img.shields.io/badge/HACS-Custom-orange.svg)](https://github.com/hacs/integration)
[![Home Assistant](https://img.shields.io/badge/HA-2024.12%2B-blue.svg)](https://www.home-assistant.io/)

## What It Does

The built-in HA Volumio integration polls every 10 seconds and offers limited controls. LitGUI replaces that with a persistent WebSocket connection for instant state updates, a full sidebar panel for browsing and playback, and 22 services for automations.

It runs alongside the built-in integration (different domain: `volumio_ws`) so you can migrate at your own pace.

## Standalone Volumio Plugin

Prefer to run LitGUI directly on your Volumio device, no Home Assistant required? The standalone plugin serves the same UI on its own port (`7777`), alongside Volumio's default interface. You can also set it as your default UI in Volumio's Appearance settings.

Use at home works on **Volumio 3 and 4**, on any hardware. Remote access and the AI features need **Volumio 4**.

**Install (available now):**

SSH into your Volumio device and run:

```bash
curl -sSL https://litgui.com/install.sh | bash
```

Then enable it in **Settings → Plugins → Installed Plugins → LitGUI** (toggle on), and open `http://<your-volumio>:7777`.

**Remote access (optional, Volumio 4):** get a pairing code on your LitGUI dashboard and enter it in LitGUI under Settings, within an hour after installing. Later, first choose "Allow linking for 10 minutes" on LitGUI's settings page in Volumio. Uninstalling the plugin ends remote access and forgets the pairing; remove the old entry on your dashboard.

A Volumio plugin store listing (beta channel) is on the way.

The rest of this README covers the Home Assistant integration.

## Features

**Sidebar Panel**: a complete music player UI inside Home Assistant:
- Now Playing view with album art, UltraBlur background, quality and source badges
- Browse your full library: local files, Qobuz, TIDAL, Spotify, web radio, podcasts
- Search across all sources with recent search history
- Queue management with drag-and-drop reorder, remove, save-as-playlist
- Playlists, Favorites, and History views
- Context menus on every item (Play Now, Play Next, Add to Queue, Add to Playlist)
- Multi-device support with top-bar device selector
- Keyboard shortcuts for power users
- Dark and light theme support via HA theme variables
- Settings panel with per-user preferences

**Real-Time Connection**: WebSocket (Socket.IO) for push-based state, not polling:
- Instant playback state updates via `pushState`
- Live queue updates via `pushQueue`
- Automatic reconnection with exponential backoff
- No external dependencies, only what Home Assistant brings

**Media Player Entity** with full playback control:
- Play, pause, stop, next, previous, seek
- Volume control (set, mute, unmute)
- Shuffle and repeat modes
- Browse media tree
- Search and play by voice with Home Assistant Assist, for example "play Rumours in the kitchen" (Home Assistant 2025.6 or newer). If a streaming service refuses to play, for example because of your subscription, Assist still says that it plays

**Audio Metadata Sensors**:
- Sample rate (e.g., "96 kHz")
- Bit depth (e.g., "24 bit")
- Track type / codec (e.g., "flac")
- Channels (e.g., "2")

**Services for Automations**: 22 services covering:
- Library: search, browse, get browse sources
- Queue: get, add, remove, move, clear, play by index, replace and play, save to playlist
- Playlists: list, create, delete, add track, remove track, play, enqueue
- Favorites: list, add, remove

All services support `SupportsResponse` for use in automations and scripts that need return data.

**Devices in LitGUI** (Home Assistant 2026.12 or newer): use your TV, receiver and speakers from Home Assistant on the player's own LitGUI page at home. On, Off, Source, Mute, and the volume up to a limit you set.
- You choose the devices under Settings → Devices & services → LitGUI for Volumio → Configure
- Offered are media players, and nothing else: no locks, doors, alarms, heating, switches, lamps or remotes
- An automation or a script can be a Run button if every step works a media player or the media players of a device that is named in it, waits, or starts another script of that kind. LitGUI looks at the steps again at every tap. A media player made of steps of your own (template, universal) follows the same rule. LitGUI can't see steps that a custom integration keeps anywhere else than in the player and the objects behind it. If a button later works other devices, it stops until you save the options again
- If an automation of yours reacts to a media device, it also runs when you use the device from LitGUI, as with its remote. Anyone on your Wi-Fi can set off automations that react to this device. If one of them unlocks or opens something, don't add the device.
- Without a limit, LitGUI shows no volume and no mute for a device. The same goes for one whose volume Home Assistant only assumes, for example over infrared
- Everyone and everything on your home network can use the chosen devices, like the music
- Away from home nobody can use them until you switch that on under Configure → Use the devices away from home too. Then anyone signed in to your LitGUI account can use them from anywhere, with the same volume limits, and set off automations that react to them. If one of them unlocks or opens something, don't add the device. Every use from away from home stands in the logbook
- Needs the LitGUI plugin on the player, with Volumio 4

**Multi-Device**: add multiple Volumio devices, each as its own entry. The panel's device selector lets you switch between them. Services target devices via `config_entry_id`.

## Installation

### Marketplace (Home Assistant 2026.11 or newer)

The former HACS is now built into Home Assistant as the Marketplace.

1. Go to **Settings → Marketplace** and select **Add from link** (top right)
2. Enter `https://github.com/jonkatz1/ha-volumio-ws` and select **Add**. The first time, Home Assistant asks you to connect a free GitHub account
3. Open "LitGUI for Volumio" in the list and install it

### HACS (older Home Assistant)

1. Open HACS in Home Assistant
2. Click the three dots menu (top right) → **Custom repositories**
3. Paste `https://github.com/jonkatz1/ha-volumio-ws` and select **Integration**
4. Click **Add**
5. Find "LitGUI for Volumio" in the HACS store and click **Download**
6. Restart Home Assistant

### Updating

Updates appear under **Settings → Updates**. Restart Home Assistant after an update. Your players, entities, names and settings stay as they are.

### Manual

1. Download `litgui-home-assistant.zip` from the newest [release](https://github.com/jonkatz1/ha-volumio-ws/releases)
2. Unpack it into a folder named `volumio_ws` inside the `custom_components/` folder of your Home Assistant configuration
3. Restart Home Assistant

## Configuration

### Adding a Device

1. Go to **Settings → Devices & Services → Add Integration**
2. Search for "LitGUI for Volumio"
3. Enter your Volumio device's IP address and port (default: 3000)
4. Give it a name (e.g., "Living Room")
5. The sidebar panel appears automatically

### Panel Toggle

Settings → Devices & services → LitGUI for Volumio → Configure → **Sidebar panel**:
- **Enable sidebar panel** (default: on) controls whether the Volumio panel appears in your Home Assistant sidebar
- The panel shows if *any* device has it enabled; it only disappears when *all* devices have it disabled

### Multiple Devices

Add each Volumio device as a separate integration entry. The panel's device selector (top bar) lets you switch between them.

## Services

All services are under the `volumio_ws` domain and require a `config_entry_id` target. They can be called from Developer Tools → Services, automations, and scripts.

### Library
| Service | Description |
|---------|-------------|
| `search` | Search across all sources. Returns grouped results. |
| `browse` | Browse a library URI. Returns items at that path. |
| `get_browse_sources` | List available browse sources (local, Qobuz, etc.). |

### Queue
| Service | Description |
|---------|-------------|
| `queue_get` | Get the current play queue. |
| `queue_add` | Add a track, album, or playlist to the queue. |
| `queue_remove` | Remove a track by queue position. |
| `queue_move` | Reorder a queue item (from position → to position). |
| `queue_clear` | Clear the entire queue. |
| `queue_play_index` | Jump to a specific queue position. |
| `replace_and_play` | Clear queue, add item, and start playback. |
| `save_queue_to_playlist` | Save the current queue as a named playlist. |

### Playlists
| Service | Description |
|---------|-------------|
| `playlist_list` | List all playlists. |
| `playlist_create` | Create a new empty playlist. |
| `playlist_delete` | Delete a playlist by name. |
| `playlist_add_track` | Add a track to an existing playlist. |
| `playlist_remove_track` | Remove a track from a playlist. |
| `playlist_play` | Clear queue and play a playlist. |
| `playlist_enqueue` | Add all tracks from a playlist to the queue. |

### Favorites
| Service | Description |
|---------|-------------|
| `favorites_list` | List all favorites. |
| `favorites_add` | Add a track to favorites. |
| `favorites_remove` | Remove a track from favorites. |

### Example Automation

```yaml
automation:
  - alias: "Morning Music"
    trigger:
      - platform: time
        at: "07:00:00"
    action:
      - action: volumio_ws.playlist_play
        data:
          config_entry_id: "your_config_entry_id"
          name: "Morning Jazz"
```

## Requirements

| | Home Assistant | Volumio |
|---|---|---|
| Panel, media player, sensors, services | 2024.12 or newer | 3 or 4 |
| Search and play by voice | 2025.6 or newer | 3 or 4 |
| Devices in LitGUI | 2026.12 or newer | 4, with the LitGUI plugin |

Home Assistant must reach your Volumio devices on port 3000. For Devices in LitGUI also on port 7777.

## License

The Home Assistant integration is free to use on your own devices. Passing on copies or selling them isn't allowed. The whole text is in [LICENSE](LICENSE). Versions before 0.3.0 keep the GPL v3 they were published with.

The Volumio plugin has the GPL v3. Its text is in the plugin's package.

## Credits

Built by [Jon Katz](https://github.com/jonkatz1) jonkatz.com
Powered by [LitGUI](https://litgui.com)
