# Camera implementation notes

## Matching snapshots to live video

DashView uses the same 1088 × 1088 scene for both. HomeKit asks for conventional camera dimensions. Advertising only square sizes previously prevented some controllers from starting a stream. Retain the standard advertised list and accept previously cached square requests.

The [Camera FFmpeg project](https://github.com/homebridge-plugins/homebridge-camera-ffmpeg) was compared using the [4.5.0 npm distribution](https://www.npmjs.com/package/@homebridge-plugins/homebridge-camera-ffmpeg/v/4.5.0). Its software resize filter fits the source inside the request while preserving aspect ratio. Its snapshot service shares pending work. Its [copy mode](https://homebridge-plugins.github.io/homebridge-camera-ffmpeg/configuration/) passes an already encoded source through. DashView generates a single silent H.264 source and shares it between viewers. It cannot copy a track until it has drawn and encoded the dashboard.

The HD path sends that native stream directly. The lower-resolution path encodes a square with square pixels and a bitrate limit. JPEGs use the shorter requested edge, capped at the native size. No path adds black borders. Concurrent requests for the same square size share an in-flight render. The next request can immediately see newer data. The Home app chooses its tile crop, overlay and cached still. There is no guarantee it will animate the transition identically on every controller.

## Timing and compression

- A [masked merge](https://ffmpeg.org/ffmpeg-filters.html#maskedmerge) of neighbouring rows preserves 18 pixels per second at 30 fps without whole-pixel holds. The small weight image expands with nearest-neighbour scaling. Only the list viewport is blended. The horizontal ticker moves one pixel per frame. Lists still intentionally pause for two seconds when looping back.
- The base is sharpened once. x264 uses zero lookahead, no B frames and progressive refresh. A complete independently decodable picture is needed on joining, recovery or content replacement. Reduced-resolution encoders also send periodic complete pictures. Tiny text and metal texture place unusual demands on compression. Changing the quantizer to 15 with an I/P ratio of 1.26 retains the opening frame quality while moderating the cost of moving rows.
- The sender frames H.264 according to [RFC 6184](https://www.rfc-editor.org/rfc/rfc6184#section-5.8). Each viewer gets independent keys, sequence numbers, feedback and a bounded send queue. DashView schedules complete pictures and spaces their packets. A small timing margin absorbs short variations in encoder output. Large IDRs still require time on the network.
- [RFC 3550](https://www.rfc-editor.org/rfc/rfc3550#section-6.4.1) and the [FFmpeg RTP muxer](https://ffmpeg.org/doxygen/trunk/rtpenc_8c_source.html) informed sender report timing. Each report pairs the wall time with the corresponding 90 kHz clock position. Timer jitter no longer pairs an irregular report time with the last frame timestamp. Do not infer a cause from the report interval alone.
- Date, schedule and visible weather changes refresh the scene. A forecast update with only new hourly metadata or a change beyond the visible agenda should leave the encoder running. Recovery requests are coalesced. Real Wi-Fi contention, decoder stalls and controller-specific caching require real-device verification.

## Local test measurements

A 125-second Apple silicon run sent a synthetic scrolling list through an encrypted loopback receiver and decoded the 1088 × 1088 stream in FFmpeg. A simulated 20 Mbit/s path with a 64 KiB burst allowance dropped zero packets. The receiver measured 33.31 ms median between frame markers, 34.92 ms at the 99th percentile and a maximum of 46.90 ms. The run included 72 snapshot requests in simultaneous groups of three. The shorter 1.1.1 run measured 37.81 ms at the 99th percentile and a 65.24 ms maximum. Run lengths and snapshot load differed.

The encoder produced about 2.1 Mbit/s in the new run versus 1.3 Mbit/s in the older sample. Interpolated scrolling changes more pixels. These are local sender and receiver measurements, not guarantees of smooth presentation on Wi-Fi or in Apple Home.

## Naming

[Homebridge documents the distinction](https://github.com/homebridge/homebridge/blob/latest/src/platformAccessory.ts#L99-L111) between the display name and accessory characteristics. Name supports reading. Configured Name on Accessory Information can notify subscribed controllers. DashView updates both on local date changes if enabled. The network discovery suffix is separate from the accessory label.

The saved home name belongs to the controller. [Apple’s HomeKit updateName API](https://developer.apple.com/documentation/homekit/hmaccessory/updatename(_:completionhandler:)) requires access to the user's home from an authorised app. This plugin has no such access. Keep the UUID, pairings and user permissions intact. Use the centred date when a controller persists a stale name.
