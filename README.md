# Homebridge DashView

[![certified-by-homebridge](https://img.shields.io/endpoint?url=https://raw.githubusercontent.com/homebridge/plugins/latest/assets/badges/homebridge-dashview.json&style=flat)](https://github.com/homebridge/plugins/wiki/Certified-by-Homebridge)
[![npm version](https://img.shields.io/npm/v/homebridge-dashview.svg?style=flat-square)](https://www.npmjs.com/package/homebridge-dashview)
[![Total npm downloads](https://img.shields.io/npm/dt/homebridge-dashview.svg)](https://www.npmjs.com/package/homebridge-dashview)
[![License](https://img.shields.io/npm/l/homebridge-dashview.svg?style=flat-square)](https://github.com/jhdyck/homebridge-dashview/blob/main/LICENSE)

DashView turns one Apple Home camera tile into a live dashboard for HomeView. See the forecast, your agenda, a shared shopping list and what’s playing. The camera is silent and needs no camera hardware or separate video plugin.

<img src="https://raw.githubusercontent.com/jhdyck/homebridge-dashview/main/docs/dashboard.jpg" alt="DashView with weather, an agenda, groceries and Now Playing on a silver background" width="480">

## Install

Use **Homebridge 2** with Node.js 22.20 or later in the 22.x series, 24.x or 26.x. DashView runs on 64-bit macOS or glibc Linux (x64 or ARM64). The Mac app is optional and only needed for Calendar & Reminders.

1. In **Homebridge → Plugins**, search for **homebridge-dashview** and install it.
2. Open **DashView → Plugin Config**. Enter your city, choose **Find city** and select the matching location if prompted. Choose **Celsius (°C)** or **Fahrenheit (°F)**.
3. Save and restart Homebridge. Wait for **Camera ready** in the log. The first launch can take a few minutes.
4. In Apple Home, choose **Add Accessory → More Options**, select **DashView** and enter the pairing code shown for the camera in the Homebridge log. The camera pairs separately from the bridge.
5. On HomeView, choose the **Home Camera** face and select **DashView**.

The first launch downloads a checksum-verified copy of [uv](https://docs.astral.sh/uv/), Python 3.14 if needed, and the renderer dependencies, including FFmpeg. Allow several hundred MB of storage and access to PyPI and GitHub. For Docker, use persistent Homebridge storage that allows executables and a network configuration that supports HomeKit discovery and video.

## Appearance

In **Plugin Config → Appearance**, choose a light or dark theme, or use **Auto** to switch at local sunrise and sunset. The selected city sets the weather and time zone. **Temperature unit** applies to the current reading and daily low and high. Celsius is the default.

Choose Silver, Starlight, Rose Pink or Space Grey for the anodized aluminum background. Pick an accent colour or enter a six-digit hex value. The seconds bar and swipe indicators can be switched off independently. Save and restart DashView to apply changes.

## Now Playing

In **Plugin Config → Now Playing**, enter HomeView’s local IPv4 address and choose **Request PIN**. Enter the four digits shown on HomeView within two minutes, choose **Pair HomeView** and save.

This optional, read-only integration shows the track and artist. Artwork and progress depend on the playback source. Homebridge needs network access to HomeView. To pair a different device, choose **Disconnect** first.

## Calendar & Reminders

[Download DashView Sync for Mac](https://github.com/jhdyck/homebridge-dashview/releases/download/v1.2.0/DashView-Sync-1.2.0-Mac.zip) · [SHA-256 checksum](https://github.com/jhdyck/homebridge-dashview/releases/download/v1.2.0/DashView-Sync-1.2.0-Mac.zip.sha256)

DashView Sync runs in the menu bar on **Apple silicon Macs with macOS 14 or later**. It reads the calendars and reminder lists you select. Anyone who can view the camera can see the items you share.

1. Unzip the download, move **DashView Sync** to **Applications** and open it.
2. The app is ad hoc signed and hasn’t been notarized by Apple. If macOS blocks it because it can’t verify the developer, proceed only if you trust the download. Open **System Settings → Privacy & Security**, scroll to **Security**, click **Open Anyway** beside DashView Sync and confirm. [Apple’s guidance](https://support.apple.com/en-us/102445)
3. In **DashView → Plugin Config → Calendar & Reminders**, copy **Server address** and choose **Show sync key**. Paste both values into **Connection** in the Mac app.
4. In **Calendars** or **Reminders**, allow full access when prompted and select the sources to display. Choose **Save & Sync**.

You can rename both widgets in Plugin Config. The agenda shows up to five events from the next seven days. Every event in progress gets a **Now** badge, including all-day events and overlapping appointments. Long reminder lists scroll in live video.

To limit when a calendar appears, click **Always** beside it and choose **Scheduled**. Set days and hours in the Mac’s local time. Use **Add hours** for additional time slots. For all-day events, use the same time zone on the Mac and dashboard.

### Background sync

Closing the window leaves the app running. Under **Connection**, enable **Open at Login** to start automatically when you sign in. **Keep Mac awake on external power** lets the display sleep while keeping sync active. Closing a laptop lid or putting the Mac to sleep can still pause updates.

The app syncs changes while awake and catches up after sleep. The dashboard marks data as delayed after five minutes and hides it after six hours without an update. After a bridge restart, the widgets repopulate on the next sync.

### Uninstall DashView Sync

Click the DashView Sync menu bar icon and choose **Help → Uninstall DashView Sync…**. Confirm to turn off Open at Login, remove the saved Keychain connection, preferences and caches, and move the app to the Trash. The app asks Homebridge to clear the displayed events and reminders. Your original calendars, lists and Homebridge plugin stay in place.

## Privacy

- DashView Sync encrypts event titles, times, schedule cutoffs and reminder titles before sending them to Homebridge. The local HTTP connection still exposes traffic metadata. Use a trusted network and keep the sync port off the public internet.
- Keep pairing codes, sync keys and Homebridge backups private. DashView stores its runtime and credentials under `dashview/` in Homebridge storage. Rendered frames can exist in temporary files and in client caches.
- City searches and forecast coordinates go to [Open-Meteo](https://open-meteo.com/). Weather data is rounded and converted for display under [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/). Artwork may come from HomeView or Apple’s artwork servers.

## Troubleshooting

- **Camera missing or unresponsive?** Check the Homebridge log for setup errors and confirm that HomeKit discovery and UDP video traffic can reach the host. For more detail, enable **Plugin Config → Diagnostics → Show diagnostic logs**, save and restart DashView. Turn it off again after troubleshooting.
- **Cropped preview?** Apple Home may crop the square 1088 × 1088 image in a wide tile. Live video shows the full dashboard on HomeView. Apple Home controls its own overlays and snapshot cache.
- **Sync unavailable?** Check that the Mac can reach Homebridge at the displayed address. If the field is blank, use the host’s private IPv4 address or `.local` name with the sync port, for example `http://homebridge.local:8789`. In Docker, make TCP port `8789` available on the LAN if using the default port.
- **Missing events or reminders?** Check the selected sources, schedule and macOS permissions. Choose **Sync Now** from the menu bar. To revoke the sync key and clear the displayed data, use **Calendar & Reminders → Connection settings → Reset key & clear data**.

[Report an issue](https://github.com/jhdyck/homebridge-dashview/issues) with the plugin version and relevant log lines. Remove addresses, keys, pairing codes and widget contents before sharing.

## Credits

DashView is [MIT licensed](https://github.com/jhdyck/homebridge-dashview/blob/main/LICENSE). [Inter](https://github.com/rsms/inter) and [Noto Color Emoji](https://github.com/googlefonts/noto-emoji) are distributed under the SIL Open Font License. HomeView integration builds on [pyatv](https://github.com/postlund/pyatv) and [HomeView integration notes](https://github.com/FredLiuuuu/ha-apple-homeview).
