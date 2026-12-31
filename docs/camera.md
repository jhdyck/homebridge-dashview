# Camera implementation notes

## Matching snapshots to live video

DashView uses the same 1088 × 1088 scene for both. HomeKit asks for conventional camera dimensions. Advertising only square sizes previously prevented some controllers from starting a stream. Retain the standard advertised list and accept previously cached square requests.

The [Camera FFmpeg project](https://github.com/homebridge-plugins/homebridge-camera-ffmpeg) was compared using the [4.5.0 npm distribution](https://www.npmjs.com/package/@homebridge-plugins/homebridge-camera-ffmpeg/v/4.5.0). Its software resize filter fits the source inside the request while preserving aspect ratio. Its snapshot service shares pending work. Its [copy mode](https://homebridge-plugins.github.io/homebridge-camera-ffmpeg/configuration/) passes an already encoded source through. DashView generates a single silent H.264 source and shares it between viewers. It cannot copy a track until it has drawn and encoded the dashboard.

HomeView can alternate between 1280 × 720 and 640 × 360 at 30 fps. Replacing the native encoder with a 360 × 360 converter and back discarded queued packets and delayed the next complete picture. Like [Camera FFmpeg’s handling of reconfiguration](https://github.com/homebridge-plugins/homebridge-camera-ffmpeg/blob/latest/src/streamingDelegate.ts#L465-L472), the plugin keeps the source running for these requests. Both map to the native stream even on a fresh start. Other low-resolution or low-fps sessions use a bitrate-limited square converter. The native stream can exceed the requested bitrate. JPEGs use the original square for requests at least 1088 pixels wide and 720 high. Smaller requests use the shorter edge. No path adds black borders. Concurrent requests for the same square size share an in-flight render. The next request can immediately see newer data. The Home app chooses its tile crop, overlay and cached still. There is no guarantee it will animate the transition identically on every controller.

## Timing and compression

- A [masked merge](https://ffmpeg.org/ffmpeg-filters.html#maskedmerge) of neighbouring rows preserves 18 pixels per second at 30 fps without whole-pixel holds. The small weight image expands with nearest-neighbour scaling. Only the list viewport is blended. The horizontal ticker moves one pixel per frame. Live grocery lists pause at the top for two seconds per loop. Long song and artist names also hold briefly at the start. Snapshots use the first grocery rows from the latest scene and the optional grey seconds track. Only the live video adds the moving seconds fill. Playback progress uses the same rounded mask in both.
- The base is sharpened once. x264 uses zero lookahead, no B frames and progressive refresh. A complete independently decodable picture is needed on joining, recovery or content replacement. Reduced-resolution encoders also send periodic complete pictures. Tiny text and metal texture place unusual demands on compression. Changing the quantizer to 15 with an I/P ratio of 1.26 retains the opening frame quality while moderating the cost of moving rows.
- The sender frames H.264 according to [RFC 6184](https://www.rfc-editor.org/rfc/rfc6184#section-5.8). Each viewer gets independent keys, sequence numbers, feedback and a bounded send queue. DashView schedules complete pictures and spaces their packets. The initial picture sets the pacing margin so subsequent frames stay on a 30 fps grid from the start. Delayed frames that can still meet their scheduled completion time retain their original timestamps. Large IDRs still require time on the network.
- [RFC 3550](https://www.rfc-editor.org/rfc/rfc3550#section-6.4.1) and the [FFmpeg RTP muxer](https://ffmpeg.org/doxygen/trunk/rtpenc_8c_source.html) informed sender report timing. Each report pairs the wall time with the corresponding 90 kHz clock position. The encrypted compound report includes a random per-session CNAME. DashView sends the first report after the first frame and uses [FFmpeg’s five-second interval](https://github.com/FFmpeg/FFmpeg/blob/master/libavformat/rtpenc.c#L580-L586) or the controller minimum, whichever is longer. Feedback remains active throughout. The impact of this change on client presentation needs device testing.
- Date, schedule and visible weather changes refresh the scene. A scheduled weather refresh has 15 seconds to complete before marking a reading delayed. A failed refresh shows the delay immediately. Changes to hourly metadata or events beyond the visible agenda leave the encoder running. Recovery requests are coalesced. Real Wi-Fi contention, decoder stalls and controller-specific caching require real-device verification.

## Local test measurements

### 1.1.7

An iPhone running Apple Home showed **No Response** with working snapshots after upgrading to 1.1.6. The sender logged 116 explicit picture requests in 32 seconds and 0.0% reported loss. The smaller slices were the only change to the opening video before feedback. Both layouts decoded locally with VideoToolbox, so the exact point of failure in Apple Home remains unknown. Version 1.1.7 restores the two-slice 1.1.5 encoder settings. With identical synthetic input the first 150 encoded frames matched 1.1.5 byte for byte. The regression test checks the actual slice count across startup, progressive refresh and recovery.

Each viewer's continuous picture requests now back off at 1.5, 3 and then 6 seconds. After 1.5 seconds of quiet, the next request is eligible again. The shared cooldown and confirmed-loss logic still apply. New viewers still get a complete picture immediately.

A 34-second encrypted local test of the installed package sent 116 picture requests spaced 275 ms apart, plus five format changes and 18 snapshot requests. The sender generated seven recovery pictures and the Mac VideoToolbox decoder continued playback. The simulated link dropped zero packets. Seven frame intervals exceeded 100 ms, with a maximum of 146 ms during forced recovery. This simulates the request pattern, not the affected iPhone's playback.

### 1.1.6

The 1.1.6 native encoder limited an H.264 slice to six rows of 16-pixel macroblocks. Losing a fragment can still invalidate that slice. A decoder that accepts the remaining slices can recover more of the frame. In a synthetic scrolling grocery list, removing a slice from the upper half of frame 35 produced up to 1,986 visibly different pixels with two slices and 927 with twelve. The comparison counts luma differences of at least 35 against the corresponding undamaged decode. This is one example, and decoders vary. The twelve-slice sample added about 3% in encoded bytes and increased the packet count. Halving the progressive refresh interval instead added about 51% in encoded bytes in this example.

For native streams, DashView checks the signed cumulative loss counter in [RTCP reports](https://www.rfc-editor.org/rfc/rfc3550#section-6.4.1). If the count has increased and remains elevated on the next advancing report, it requests a new independently decodable picture. It ignores duplicates and older reports, waits for two quiet reports before rearming and limits automatic recovery to once per six seconds across viewers. Direct picture requests still work. Requests arriving during the 1.5-second cooldown share one pending refresh, which a new full picture cancels. A recovery picture can briefly interrupt motion. Without usable feedback, the normal progressive refresh continues.

The damaged-slice decode test compares the first ten frames starting with a fresh picture against an intact stream. The grocery viewport matched byte for byte. A separate 65-second encrypted loopback run delivered 1,952 frames with nine size changes and 36 snapshot requests. The median frame interval was 33.33 ms, the 99th percentile 34.49 ms and the maximum 35.04 ms. The simulated 20 Mbit/s link with a 64 KiB burst allowance dropped no packets. These measurements exclude the physical display, Wi-Fi and the deliberate loss test.

### 1.1.4

A 125-second encrypted loopback test with scrolling reminders, 18 changes between HD and 640 × 360 requests and 72 snapshot requests delivered 3,752 frames. The receiver measured a median completion interval of 33.34 ms, 34.63 ms at the 99th percentile and 39.30 ms maximum. The longest measured encoder output gap was 71.55 ms. The simulated 20 Mbit/s link with a 64 KiB burst allowance dropped no packets. The run covered steady content. It did not include full content replacements, Wi-Fi or Apple Home playback.

For diagnosis, compare the count of send gaps over 50 ms with the frequency of visible pauses. At 30 fps, regular pauses with no corresponding send gaps warrant a check of the path to the viewing device and the player. At lower frame rates, gaps over 50 ms can be normal.

### 1.1.3

An encrypted loopback test with synthetic scrolling reminders alternated the 1280 × 720 and 640 × 360 requests. With 1.1.2, five changes in 33 seconds produced five gaps over 100 ms, peaking at 269 ms. With 1.1.3, 18 changes in 125 seconds produced one opening IDR, no resolution changes and no gaps over 100 ms. FFmpeg decoded a 1088 × 1088 stream. The receiver measured a median of 33.33 ms between completed frames, 34.66 ms at the 99th percentile and 39.10 ms maximum. The longer run included 72 simultaneous or overlapping snapshot requests in groups of three. Neither run dropped packets at the simulated 20 Mbit/s link with a 64 KiB burst allowance. The older sender discarded queued packets during format changes.

These tests measure transmission and decoding. Actual Apple Home presentation and network conditions still need verification.

### 1.1.2

A 125-second Apple silicon run sent a synthetic scrolling list through an encrypted loopback receiver and decoded the 1088 × 1088 stream in FFmpeg. A simulated 20 Mbit/s path with a 64 KiB burst allowance dropped zero packets. The receiver measured 33.31 ms median between frame markers, 34.92 ms at the 99th percentile and a maximum of 46.90 ms. The run included 72 snapshot requests in simultaneous groups of three. The shorter 1.1.1 run measured 37.81 ms at the 99th percentile and a 65.24 ms maximum. Run lengths and snapshot load differed.

The encoder produced about 2.1 Mbit/s in the new run versus 1.3 Mbit/s in the older sample. Interpolated scrolling changes more pixels. These are local sender and receiver measurements, not guarantees of smooth presentation on Wi-Fi or in Apple Home.

## Date and camera name

The date is drawn inside the dashboard, using the configured city’s time zone or the host clock. The camera identity stays the same across upgrades. DashView ignores the obsolete `dateName` setting and removes it when settings are saved. Apple Home may retain a previously saved name, which the homeowner can edit in the Home app.
