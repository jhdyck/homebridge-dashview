# Developing DashView

Use a Node.js version supported by `package.json`. Run `npm ci` and `npm test`. The Homebridge integration suite uses loopback networking and a separate storage directory under `.local/hb`. The first run downloads the renderer dependencies. Run `npm run check:package` to validate the schema, versions and npm file list.

For renderer checks, install `renderer/requirements.txt` in a Python 3.14 virtual environment and run `python test/renderer_test.py`. See [camera architecture](docs/camera.md) for streaming and snapshot behaviour.

## DashView Sync

On an Apple silicon Mac with the Xcode command line tools, run `sh scripts/build-sync.sh`. The app ZIP and SHA-256 checksum are written to `outputs/`. Local builds use ad hoc signing by default.

To check the Mac sync logic and its interoperability with the plugin, run these commands from the repository root.

```sh
mkdir -p .local
swiftc -parse-as-library -target arm64-apple-macos14.0 mac/AppFiles.swift mac/SyncCore.swift mac/Updates.swift test/SyncCoreTest.swift -o .local/sync-core-test
DASHVIEW_TEST_SWIFT=1 npm test
```

Use synthetic examples for bug reports and fixtures. Keep local configuration, credentials, recordings and build products out of commits.
