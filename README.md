# Homebridge DashView

A single, silent dashboard camera for Apple Home and HomeView. Check the weather, see your next appointments, follow a shopping list and see what's playing from the Home Camera face.

<img src="https://raw.githubusercontent.com/jhdyck/homebridge-dashview/main/docs/dashboard.jpg" alt="DashView in Silver with a light theme, example appointments and groceries" width="480">

## Install

1. In **Homebridge → Plugins**, search for **homebridge-dashview** and install it. Use Homebridge 2 with Node 22.20+, 24 or 26 on 64-bit macOS or glibc Linux (Intel/AMD or ARM). For Docker, use a compatible Linux image with persistent, executable Homebridge storage and working HomeKit networking.
2. Open **DashView → Settings**. Enter your city, choose **Find city** and select the correct province or state and country. Save and restart Homebridge. Allow several minutes for the first start. The log will say **Camera ready**.
3. In Apple Home, choose **Add Accessory → More Options**. Select the nearby DashView camera and enter the setup code shown for it in the Homebridge log. The camera pairs separately, even if Homebridge is already paired.
4. Open the camera on your iPhone. On HomeView, choose the **Home Camera** face and select this camera. Reopen plugin settings for the optional integrations below.

DashView manages its own camera, snapshots and encrypted video. No Camera FFmpeg plugin, separate dashboard server or camera hardware is required. The first launch downloads a checksum-verified copy of [uv](https://docs.astral.sh/uv/), Python 3.14 if needed, and pinned packages including Pillow, pyatv and the FFmpeg binary shipped by imageio-ffmpeg. Allow several hundred MB of storage and access to PyPI and GitHub. Later starts reuse the environment in the Homebridge storage directory under `dashview/`. Updates use Homebridge's plugin manager.

## Appearance

- **Dashboard Theme** offers Light, Dark and Auto. Auto uses local sunrise and sunset with a two-second transition. Choose **Silver**, **Starlight**, **Rose Pink** or **Space Grey** for the brushed metal background.
- **Accent Colour** accepts a six-digit hex value. The default is `#B42C2C`.
- **Location** sets the weather in Celsius, time zone, date and daylight calculations. An example is `Waterloo, Ontario, Canada`. Without a resolved location, the camera uses the host clock, Auto falls back to light and the weather card asks for a location.
- **Show seconds bar** controls the moving line near the bottom of the dashboard. **Show swipe indicators** controls both short bars at the top and bottom. Both switches default to on and work independently of the date. Apple Home controls its own overlays.
- **Day and date** always appear in the middle of the footer. If you tried automatic camera naming and Apple Home still shows an old date, rename the camera to **DashView** once in Apple Home. There is no need to pair it again.
- **Calendar events** use one title size. Long titles end with an ellipsis to leave room for the Now badge.

The native stream is 1088 × 1088 at 30 fps, with an optional seconds bar, scrolling lists and track information. During steady playback the encoder refreshes the image in small sections to avoid periodic bursts. Opening another viewer, recovering from packet loss or changing dashboard content can briefly interrupt motion. HomeKit negotiates standard camera sizes. At 30 fps, HD and 640 × 360 requests share the native square video. HomeView can switch between these requests without restarting the encoder or lowering the resolution. This uses more bandwidth than a reduced stream, which can affect remote viewing over slow links. Other small streams and lower frame rates still use conversion. HD snapshots use the same 1088 × 1088 artwork. No black borders are added. Home may crop the top and bottom of the dashboard in a wide tile. Open it to see the full image. HomeKit may show a microphone control because the camera negotiates an audio endpoint for compatibility. DashView never captures or sends sound. Snapshots show the top of the current grocery list and a grey seconds track when enabled. Now Playing still shows playback progress. Apple Home controls snapshot caching, live viewing and native overlays. Local tests cover HomeKit stream setup and encrypted video on Apple silicon. Confirm playback on your own devices.

## Now Playing

On first setup, **save the plugin and restart Homebridge**. Wait for **Camera ready** and reopen settings. The first start installs the pairing software. You can enter HomeView’s local IPv4 address before or after this step. Once DashView is running, choose **Request PIN** without saving again. Enter the four digits displayed on HomeView within two minutes and choose **Pair HomeView**. Save any changes to the address.

The widget shows the title and artist with a rounded progress bar when playback timing is available. Use **Disconnect** before changing receivers. Homebridge needs LAN access to that device. The integration is read-only and experimental. Artwork, timing and metadata depend on HomeView and the playback source.

## Calendar & Reminders

1. Update **Homebridge DashView to 1.1.0 or later** and restart its child bridge. Existing cameras stay paired. In **Calendar & Reminders**, set **Calendar widget title** and **Reminders widget title** and copy the server address. Settings can show this address before the first save. The sync key becomes available after the plugin starts. If several interfaces are present and no address is shown, use the LAN address of your Homebridge host and the configured sync port. Use a private IPv4 address or a `.local` hostname reachable from the Mac. In Docker, make TCP port 8789 available on your LAN.
2. If you used an older sync app, quit it and choose **Connection settings → Reset key & clear data** once. This invalidates the old key and clears the displayed calendar and reminders until the next sync. Choose **Show sync key** and copy the key privately.
3. [Download DashView Sync 1.1.1 for Apple silicon](https://github.com/jhdyck/homebridge-dashview/raw/refs/heads/main/mac/DashView-Sync-1.1.1-Mac.zip) for macOS 14 or later. [SHA-256 checksum](https://github.com/jhdyck/homebridge-dashview/blob/main/mac/DashView-Sync-1.1.1-Mac.zip.sha256). The app has an ad hoc signature and is not notarized. macOS may block it. You can also build from source with the Swift command line tools using `sh scripts/build-sync.sh`.
4. Quit the previous version from its menu bar icon. Extract the ZIP in Downloads, move **DashView Sync** to Applications and open it. Paste the address and key under **Connection**. **Save Connection** stores them in Keychain before you choose any sources. The first sync verifies the details.
5. Allow access under **Calendars** or **Reminders** and select the sources to combine. Choose **Save & Sync**. Closing the window keeps the app in the menu bar. If access was denied, open **System Settings → Privacy & Security → Calendars** or **Reminders**, grant DashView Sync full access and return to the app. The app also has a **Refresh** button.

Each calendar defaults to **Always**. Choose **Scheduled** to set when that calendar appears, using the Mac’s local time. **Add hours** lets you specify different times for Friday or split a day into two windows. Only currently visible calendars are sent. The dashboard hides scheduled entries at closing time even if the Mac is offline. New windows need a sync to start. Use matching time zones on the Mac and dashboard for all-day events.

The combined feed includes up to 200 appointments over seven days and 200 incomplete reminders. Up to five appointments appear at once. Long grocery lists scroll in live video and pause for two seconds each time they return to the top. Data is marked delayed after five minutes and hidden after six hours. A bridge restart clears it until the next sync.

### Background sync

DashView Sync listens for changes, combines bursts of edits, checks schedules about once a minute and reuses unchanged data between refreshes. It sends a small update about every two minutes while awake and refreshes source data at least every 15 minutes while connected. For automatic startup, choose **Connection → Manage in Login Items**. Under **Open at Login**, click **+** and choose **DashView Sync** in Applications. Remove any obsolete copy from that list. Builds signed with a developer identity have an in-app toggle.

**Keep Mac awake on external power** is optional and off by default. While connected to DashView on external power, it prevents [idle system sleep](https://developer.apple.com/documentation/iokit/kiopmassertiontypepreventuseridlesystemsleep) and lets the display sleep. Keeping a Mac awake uses extra energy. Unplugging a laptop releases the request. Closing the lid or choosing Sleep can still suspend syncing. The app catches up when the Mac wakes.

## Privacy and troubleshooting

DashView Sync 1.1 stores the connection in macOS Keychain. It encrypts event titles, times, visibility cutoffs and reminder titles before sending them to the plugin. The local HTTP connection still exposes traffic metadata. The first successful encrypted sync permanently disables legacy plaintext uploads in that Homebridge storage directory. Earlier clients send the key and data in clear text. Use a trusted LAN and never forward the sync port to the internet. Keep the sync key, HomeView pairing file and Homebridge backups private. Anyone who can view the camera can see the displayed information. Rendered frames may be held in temporary files and cached by clients. The plugin supplies no web dashboard or public image URL.

City searches and forecast coordinates go to [Open-Meteo](https://open-meteo.com/). Weather readings are rounded and formatted under [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/). Artwork may come from the receiver or Apple's artwork servers. No Apple ID is needed.

If the camera does not appear, check the Homebridge log for setup or port errors. Ensure that HomeKit discovery and UDP traffic work on your LAN. When moving from the original DashView, keep the old setup until the new camera works. Pairing and sync credentials are independent.

- **Sync rejected** – Check the entire Server Address in DashView Sync. The plugin defaults to port `8789`. The original DashView server normally uses `8788` on the same host. Copy the address from the plugin, then choose **Save & Sync** and check the last sync time.
- **No Response or uneven playback** – Enable **Diagnostics → Show diagnostic logs**, save and restart the DashView child bridge. View the live camera for at least 30 seconds, close it and check **Homebridge → Logs**. Then disable diagnostics and restart again. Diagnostics are off by default. Normal warnings and errors still appear.

### Reading diagnostic logs

- **Camera start** includes requested dimensions, frame rate, bitrate and actual square output. A direct stream keeps its own encoder bitrate. **Camera reconfigure** with **stream unchanged** means the current encoder kept running. **Camera delivery** reports frames sent per second, the largest gap between completed sends and the number of gaps over 50 ms in each 30-second interval. At 30 fps the expected interval is about 33 ms. **Camera stopped** summarises the session. These measure the sender. The device can still delay or drop frames.
- **Receiver loss and jitter** appear when supplied by the viewer. A missing loss report is different from zero loss. Frequent picture requests indicate the receiver needs another complete frame. Compare timestamps with content refreshes and new viewers.
- **Ghosting or smearing** – If moving text leaves trails, look for **Recovering a picture after confirmed packet loss** or **Recovering a picture after receiver feedback**. A single missing packet may round to 0.0% in the log. The stream can briefly pause as a full picture arrives. If the issue repeats, note which widget was moving, whether it followed a snapshot and whether other viewers saw it at the same time.
- **Snapshot** includes output size and generation time. For a 1280 × 720 request, expect 1088 × 1088 output.
- **Sync HTTP** reports results without the data. A 401 points to the key or an expired challenge, 426 to an old client, and 503 to a renderer that is still starting. Repeated identical results are limited to once every 30 seconds. Weather and Now Playing report availability changes.
- If reporting a problem, include only the relevant DashView lines, plugin version, device and approximate time. Review excerpts first. Keep pairing codes, keys, addresses, backup files and widget contents private.

## Development

See the [release checklist](https://github.com/jhdyck/homebridge-dashview/blob/main/docs/release-checks.md) and [camera implementation notes](https://github.com/jhdyck/homebridge-dashview/blob/main/docs/camera.md).

Run `npm ci` and `npm test` with a supported Node version. Tests use a private Homebridge storage folder in `.local/hb` and loopback networking. Run `python3 test/renderer_test.py` with the packages in `renderer/requirements.txt` installed. The reference tests compare light and dark frames with the original DashView 1.16.0 renderer. Text shaping may vary by host, particularly with optional FriBidi support. The tests include both reference variants.

On Apple silicon, run `mkdir -p .local && swiftc -parse-as-library -target arm64-apple-macos14.0 mac/SyncCore.swift test/SyncCoreTest.swift -o .local/sync-core-test && .local/sync-core-test`. Use `DASHVIEW_TEST_SWIFT=1 npm test` to also check encrypted sync from Swift to the plugin over loopback.

MIT licensed. [Inter](https://github.com/rsms/inter) and [Noto Color Emoji](https://github.com/googlefonts/noto-emoji) are distributed under the SIL Open Font License. See the included font licenses. HomeView integration builds on [pyatv](https://github.com/postlund/pyatv) and [HomeView integration notes](https://github.com/FredLiuuuu/ha-apple-homeview).
