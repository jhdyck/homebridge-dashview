#!/bin/sh
set -eu
cd "$(dirname "$0")/.."
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
bundle="$work/DashView Sync.app"
mkdir -p .local/swift outputs "$bundle/Contents/MacOS"
mkdir -p "$work/DashView.iconset" "$bundle/Contents/Resources"
swift -module-cache-path "$PWD/.local/swift" scripts/icon.swift "$work/DashView.iconset" "$bundle/Contents/Resources"
iconutil -c icns "$work/DashView.iconset" -o "$bundle/Contents/Resources/DashView.icns"
cp mac/Info.plist "$bundle/Contents/"
version=$(/usr/libexec/PlistBuddy -c 'Print :CFBundleShortVersionString' mac/Info.plist)
archive="DashView-Sync-$version-Mac.zip"
swiftc -parse-as-library -O -target arm64-apple-macos14.0 -module-cache-path "$PWD/.local/swift" mac/*.swift -o "$bundle/Contents/MacOS/DashViewSync"
codesign --force --options runtime --entitlements mac/DashViewSync.entitlements --sign "${SIGN_IDENTITY:--}" "$bundle"
codesign --verify --strict "$bundle"
codesign -d --xml --entitlements - "$bundle" > "$work/signed.plist"
test "$(/usr/libexec/PlistBuddy -c 'Print :com.apple.security.personal-information.calendars' "$work/signed.plist")" = true
ditto -c -k --norsrc --keepParent "$bundle" "outputs/$archive"
(cd outputs && shasum -a 256 "$archive" > "$archive.sha256")
