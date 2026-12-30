#!/bin/sh
set -eu
cd "$(dirname "$0")/.."
work=$(mktemp -d)
bundle="$work/Homebridge DashView Sync.app"
mkdir -p outputs "$bundle/Contents/MacOS"
mkdir -p "$work/DashView.iconset" "$bundle/Contents/Resources"
swift -module-cache-path "${TMPDIR:-/tmp}/dashview-swift" scripts/icon.swift "$work/DashView.iconset"
iconutil -c icns "$work/DashView.iconset" -o "$bundle/Contents/Resources/DashView.icns"
cp "$work/DashView.iconset/icon_256x256.png" "outputs/Homebridge-DashView-Sync-1.0.0-Icon.png"
cp mac/Info.plist "$bundle/Contents/"
swiftc -parse-as-library -O -target "$(uname -m)-apple-macos14.0" -module-cache-path "${TMPDIR:-/tmp}/dashview-swift" mac/DashViewSync.swift -o "$bundle/Contents/MacOS/DashViewSync"
codesign --force --sign - "$bundle"
codesign --verify --strict "$bundle"
ditto -c -k --norsrc --keepParent "$bundle" "outputs/Homebridge-DashView-Sync-1.0.0-Mac.zip"
(cd outputs && shasum -a 256 "Homebridge-DashView-Sync-1.0.0-Mac.zip" > "Homebridge-DashView-Sync-1.0.0-Mac.zip.sha256")
