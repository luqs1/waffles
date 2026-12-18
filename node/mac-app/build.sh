#!/bin/sh
# Build Waffles.app (was yapping.app), one per chip plus a universal one, and
# what the server publishes for it:
#   sh mac-app/build.sh
#     → dist/mac-app/{arm64,x64,universal}/Waffles.app
#       dist/Waffles-darwin-{arm64,x64}.zip   Waffles.app, for the installer and the app's updater
#       dist/waffles-mac.json                 version, build, sizes and SHA-256s of those two
#       dist/Waffles-mac.zip                  universal Waffles.app: the "Download for Mac" button
#       dist/yapping-darwin-{arm64,x64}.zip   the same app in a folder named yapping.app, and
#       dist/yapping-mac.json                 its manifest: what apps from before the rename look
#                                             for. Their updater swaps the bundle in place, name
#                                             and all; the new app then renames itself (Install.swift).
#
# Bundle id, signing identity, launchd label and the executable's own name
# (Contents/MacOS/yapping) stay as they were, so Full Disk Access, Login
# Items and old login agents carry over. Only what people see is "Waffles".
#
# Inside the bundle:
#   Contents/MacOS/yapping            the app (Swift: window, menu bar, keeps the node running)
#   Contents/MacOS/yap                the node (the Bun binary for that chip)
#   Contents/Resources/ui/sidebar.html  the page the window shows
#   Contents/Resources/AppIcon.icns
#
# Needs only Apple's Command Line Tools (swiftc, codesign, iconutil) and Bun.
# Signing: see signing.sh (YAP_SIGN_ID; a kept self-signed identity by default).
# YAP_NOTARY_PROFILE=<notarytool profile> notarizes and staples, with a Developer ID.
# YAP_BUILD=<integer> sets the build number (default: the time, YYYYMMDDHHMM).
set -eu
cd "$(dirname "$0")/.."
HERE=mac-app
MIN="${MACOSX_DEPLOYMENT_TARGET:-12.0}"

# The page first: the node may embed it when it is compiled, and the bundle carries it too.
(cd ../ui && (bun install --frozen-lockfile >/dev/null 2>&1 || bun install >/dev/null) && bun build.ts >/dev/null)
# Always compile the node afresh: a bundle must never carry a `yap` older than the source beside it.
bun install --frozen-lockfile >/dev/null 2>&1 || bun install >/dev/null
for t in arm64 x64; do
  bun build src/cli.ts --compile --minify --target="bun-darwin-$t" --outfile="dist/yap-darwin-$t" >/dev/null
done

HOST=arm64; [ "$(uname -m)" = x86_64 ] && HOST=x64
VERSION=$("dist/yap-darwin-$HOST" --version)
BUILD="${YAP_BUILD:-$(date -u +%Y%m%d%H%M)}"
OUT=dist/mac-app
rm -rf "$OUT" && mkdir -p "$OUT/obj"

echo "building the app (Swift) for arm64 and x86_64, macOS $MIN+"
for a in arm64 x86_64; do
  swiftc -O -swift-version 5 -target "$a-apple-macos$MIN" -o "$OUT/obj/yapping-$a" "$HERE"/Sources/*.swift
done
lipo -create "$OUT/obj/yapping-arm64" "$OUT/obj/yapping-x86_64" -output "$OUT/obj/yapping"

mkdir -p dist/mac-icon && swift "$HERE/make-icon.swift" dist/mac-icon/AppIcon.icns >/dev/null
# Both nodes in one file, for the universal app. (Copied first: lipo reading
# them in place was killed by the system on one Mac; from a copy it isn't.)
cp dist/yap-darwin-arm64 "$OUT/obj/yap-a" && cp dist/yap-darwin-x64 "$OUT/obj/yap-x"
lipo -create "$OUT/obj/yap-a" "$OUT/obj/yap-x" -output "$OUT/obj/yap-universal"

# codesign only finds an identity in a keychain on the search list. Put the
# signing keychain there for the length of this build, then put the list back.
KC=$(sh "$HERE/signing.sh" keychain)
if [ -n "$KC" ]; then
  KEPT=$(security list-keychains -d user | sed 's/^ *"//; s/"$//')
  restore_keychains() { printf '%s\n' "$KEPT" | tr '\n' '\0' | xargs -0 security list-keychains -d user -s; }
  trap restore_keychains EXIT
  case "$KEPT" in *"$KC"*) ;; *) { printf '%s\n' "$KC"; printf '%s\n' "$KEPT"; } | tr '\n' '\0' | xargs -0 security list-keychains -d user -s ;; esac
fi
eval "set -- $(sh "$HERE/signing.sh")"
REAL_ID=""; case "${YAP_SIGN_ID:-}" in ""|-) ;; *) REAL_ID=1 ;; esac

for arch in arm64 x64 universal; do
  APP="$OUT/$arch/Waffles.app"
  mkdir -p "$APP/Contents/MacOS" "$APP/Contents/Resources/ui"
  sed -e "s/__VERSION__/$VERSION/" -e "s/__BUILD__/$BUILD/" -e "s|__NEXT_SIGNER__|${YAP_NEXT_SIGNER:-}|" "$HERE/Info.plist" > "$APP/Contents/Info.plist"
  cp "$OUT/obj/yapping" "$APP/Contents/MacOS/yapping"
  if [ "$arch" = universal ]; then cp "$OUT/obj/yap-universal" "$APP/Contents/MacOS/yap"; else cp "dist/yap-darwin-$arch" "$APP/Contents/MacOS/yap"; fi
  chmod 755 "$APP"/Contents/MacOS/*
  cp dist/mac-icon/AppIcon.icns dist/mac-icon/MenuIcon.png dist/mac-icon/MenuIcon@2x.png "$APP/Contents/Resources/"
  cp "$HERE/brand/Wordmark.png" "$APP/Contents/Resources/Wordmark.png"
  cp ../ui/dist/sidebar.html "$APP/Contents/Resources/ui/sidebar.html"
  # Inside out: the node first, then the bundle that seals it.
  if [ -n "$REAL_ID" ]; then
    codesign --force "$@" --identifier dev.luqmaan.yapping.yap --entitlements mcpb/entitlements.plist "$APP/Contents/MacOS/yap"
  else
    codesign --force "$@" --identifier dev.luqmaan.yapping.yap "$APP/Contents/MacOS/yap"
  fi
  codesign --force "$@" --identifier dev.luqmaan.yapping "$APP"
  codesign --verify --strict --deep "$APP"
  if [ -n "${YAP_NOTARY_PROFILE:-}" ]; then
    ditto -c -k --keepParent "$APP" "$OUT/notarize-$arch.zip"
    xcrun notarytool submit "$OUT/notarize-$arch.zip" --keychain-profile "$YAP_NOTARY_PROFILE" --wait
    xcrun stapler staple "$APP"
    rm -f "$OUT/notarize-$arch.zip"
  fi
  if [ "$arch" = universal ]; then
    rm -f dist/Waffles-mac.zip
    ditto -c -k --keepParent "$APP" dist/Waffles-mac.zip
    continue
  fi
  rm -f "dist/Waffles-darwin-$arch.zip" "dist/yapping-darwin-$arch.zip"
  ditto -c -k --keepParent "$APP" "dist/Waffles-darwin-$arch.zip"
  # The bridge for apps from before the rename: the same signed bundle, in a folder named yapping.app.
  rm -rf "$OUT/bridge-$arch" && mkdir -p "$OUT/bridge-$arch"
  ditto "$APP" "$OUT/bridge-$arch/yapping.app"
  (cd "$OUT/bridge-$arch" && ditto -c -k --keepParent yapping.app "../../yapping-darwin-$arch.zip")
  rm -rf "$OUT/bridge-$arch"
done
rm -rf "$OUT/obj"

entry() { printf '{ "file": "%s-darwin-%s.zip", "sha256": "%s", "size": %s }' "$1" "$2" "$(shasum -a 256 "dist/$1-darwin-$2.zip" | cut -d' ' -f1)" "$(stat -f %z "dist/$1-darwin-$2.zip")"; }
for n in Waffles yapping; do
  m=$(echo "$n" | tr A-Z a-z)
  printf '{\n  "version": "%s",\n  "build": %s,\n  "minOS": "%s",\n  "arm64": %s,\n  "x64": %s,\n  "universal": { "file": "Waffles-mac.zip", "sha256": "%s", "size": %s }\n}\n' \
    "$VERSION" "$BUILD" "$MIN" "$(entry $n arm64)" "$(entry $n x64)" "$(shasum -a 256 dist/Waffles-mac.zip | cut -d' ' -f1)" "$(stat -f %z dist/Waffles-mac.zip)" > "dist/$m-mac.json"
done

echo
codesign -d -r- "$OUT/$HOST/Waffles.app" 2>&1 | sed -n 's/^designated => /signed as: /p'
ls -lh dist/Waffles-darwin-*.zip dist/Waffles-mac.zip dist/yapping-darwin-*.zip dist/waffles-mac.json dist/yapping-mac.json
echo "Waffles $VERSION (build $BUILD). Publish: copy the zips, then waffles-mac.json and yapping-mac.json, to the server's \$YAP_DATA/dl/."
