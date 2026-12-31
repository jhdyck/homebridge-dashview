# Release and Homebridge certification checklist

This is a maintainer checklist. DashView has not applied for certification. The [Certified by Homebridge process](https://github.com/homebridge/plugins/wiki/Certified-by-Homebridge) includes automated checks followed by human review. Recheck [the current requirements](https://github.com/homebridge/plugins/blob/latest/CHECKS.md) before applying.

## Repeat for each stable release

1. Run `npm ci`, `npm run check:package`, `npm audit --omit=dev --audit-level=high` and `npm outdated --omit=dev`. Confirm the installed Homebridge development version matches the current stable Homebridge. Check pinned Python packages and the bundled FFmpeg build separately. npm audit does not cover them.
2. Run `npm test` with each supported Node major. Run the Python renderer tests and the optional Swift interoperability test as described in the README. Install the generated tarball in an isolated directory and test that copy. Inspect its file list. Never include local settings, keys, sample recordings, caches or the separately distributed Mac app.
3. Check a cold install and a warm restart on macOS and glibc Linux, including a low-power ARM host. The first run needs download access and storage. Exercise a failed download, no location, invalid settings, an occupied port and a network outage. Verify Homebridge remains responsive and shutdown releases the sockets within 12 seconds. Check file modes and verify that runtime data stays under Homebridge storage.
4. Exercise real Apple Home clients and HomeView. Reopen the camera from wide tiles, switch between live and snapshots, open a second viewer and test loss recovery. Check the local midnight transition, a manually renamed camera, schedule boundaries, light/dark changes, sync key rotation, Now Playing and both indicator switches. Confirm the centred date updates independently of the saved Apple Home label.
5. Review diagnostic output with fabricated calendar, list and media data. Inspect normal, debug and error paths for personal information. Keep raw FFmpeg stderr and pairing data out of logs. Document the pinned renderer bootstrap, network listeners, third-party packages, temporary images and separate Mac binaries for the human reviewer.
6. Push the matching source to the public, unarchived, MIT-licensed repository. Keep Issues enabled, all features free, and published versions current. Publish the tested stable npm tarball, check the registry integrity and publish GitHub release notes tied to the same commit. Check the listing in Homebridge.

## Local evidence for 1.1.7

- All 15 renderer tests passed. The Homebridge tests passed on Node 22, 24 and 26 with Swift interoperability on Node 24. The isolated package passed camera, setup and settings tests. Package preflight, production dependency audit and Mac archive checks passed.
- The [camera notes](camera.md) cover the 1.1.5 comparison and encrypted playback under repeated picture requests. Retest Apple Home on the affected iPhone and HomeView with the Linux host before considering this device-verified.

## Local evidence for 1.1.6

- The Homebridge suite passed on Apple silicon with Node 22.24.0, 24.24.0 and 26.15.1 and Homebridge 2.6.0. Swift interoperability ran on Node 24. All 14 renderer tests passed, including recovery after a missing H.264 slice.
- The [camera notes](camera.md) record the loss simulation and the 65-second encrypted stream test. The runtime npm audit reported no known vulnerabilities. The unchanged Mac 1.1.1 ZIP passed its checksum and archive integrity checks.
- Real-device playback after loss, Linux and low-power ARM validation and independent Homebridge review remain outstanding.

## Local evidence for 1.1.2

- Package preflight checks the platform schema, metadata, supported engines, dependencies, lifecycle scripts and a distribution allowlist. Homebridge loads the platform in the integration test.
- The Apple silicon suite passed on Node 22.24.0, 24.24.0 and 26.15.1 with Homebridge 2.6.0. It covers settings, offline geocoding, restart, port reuse, feedback, reconfiguration, late joins and sync. Renderer tests cover square geometry, motion and local midnight. The production npm audit reported no known vulnerabilities at test time.
- The repository was public, unarchived and accepting issues. Real device coverage, Linux compatibility, cold-start/upgrade review and a published GitHub release must be confirmed before applying. The checks here cannot replace Homebridge’s own review.

When the maintainer decides to apply, use the official **Get Certified** request. Opening that request starts the public process. Do not display a certification badge in advance.
