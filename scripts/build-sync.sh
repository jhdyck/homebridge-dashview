#!/bin/sh
set -eu
cd "$(dirname "$0")/.."
work=$(mktemp -d)
bundle="$work/DashView Sync.app"
mkdir -p .local/swift outputs "$bundle/Contents/MacOS"
mkdir -p "$work/DashView.iconset" "$bundle/Contents/Resources"
swift -module-cache-path "$PWD/.local/swift" scripts/icon.swift "$work/DashView.iconset"
iconutil -c icns "$work/DashView.iconset" -o "$bundle/Contents/Resources/DashView.icns"
cp "$work/DashView.iconset/icon_256x256.png" "outputs/DashView-Sync-1.1.1-Icon.png"
cp mac/Info.plist "$bundle/Contents/"
set --
if [ "${SIGN_IDENTITY:--}" = "-" ]; then set -- -D AD_HOC; fi
swiftc "$@" -parse-as-library -O -target "arm64-apple-macos14.0" -module-cache-path "$PWD/.local/swift" mac/SyncCore.swift mac/DashViewSync.swift -o "$bundle/Contents/MacOS/DashViewSync"
codesign --force --options runtime --entitlements mac/DashViewSync.entitlements --sign "${SIGN_IDENTITY:--}" "$bundle"
codesign --verify --strict "$bundle"
codesign -d --xml --entitlements - "$bundle" > "$work/signed.plist"
test "$(/usr/libexec/PlistBuddy -c 'Print :com.apple.security.personal-information.calendars' "$work/signed.plist")" = true
ditto -c -k --norsrc --keepParent "$bundle" "outputs/DashView-Sync-1.1.1-Mac.zip"
(cd outputs && shasum -a 256 "DashView-Sync-1.1.1-Mac.zip" > "DashView-Sync-1.1.1-Mac.zip.sha256")
