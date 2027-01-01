# Camera architecture

DashView renders a 1088 × 1088 scene for live video and snapshots. Apple Home negotiates conventional camera dimensions and controls how its tiles crop the square image. The plugin accepts up to two live viewers and sends no audio.

## Live video

At 30 fps, requests at least 1024 pixels wide and 640 × 360 requests use the same H.264 stream. HomeView can switch between these formats without restarting the encoder. The shared stream can exceed the requested bitrate. Smaller or lower-frame-rate streams use a bitrate-limited converter.

The renderer uses progressive refresh between complete pictures. Opening a stream, changing visible content or recovering from packet loss can require a complete picture. Repeated picture requests back off to limit interruptions. Each viewer has independent encryption keys, feedback and a bounded send queue.

## Snapshots

HD requests at least 1088 pixels wide and 720 pixels high use the native square. Smaller snapshots use the shorter requested edge. Concurrent requests of the same size share a render. Snapshots show the first page of reminders and a neutral seconds track when enabled.

## Diagnostics

Enable **Show diagnostic logs** in Plugin Config to inspect the requested and actual stream dimensions, frame delivery, feedback and snapshot timing. A missing receiver report does not establish zero packet loss. Sender timing alone cannot establish what a viewer displayed. Disable diagnostics after collecting the relevant lines.
