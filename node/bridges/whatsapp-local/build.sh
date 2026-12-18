#!/bin/sh
# Build the local WhatsApp bridge's helper for both Mac architectures, into node/dist/.
#   sh bridges/whatsapp-local/build.sh   → dist/yap-wa-ax-darwin-arm64, dist/yap-wa-ax-darwin-x64
#
# Needs only the Command Line Tools (swiftc); no Xcode. Apple's toolchain
# builds either architecture from either kind of Mac.
set -eu
cd "$(dirname "$0")"
OUT="$(cd ../.. && pwd)/dist"
mkdir -p "$OUT"
MIN="${MACOSX_DEPLOYMENT_TARGET:-12.0}"
for arch in arm64 x64; do
  triple=arm64-apple-macos$MIN
  [ "$arch" = x64 ] && triple=x86_64-apple-macos$MIN
  echo "building dist/yap-wa-ax-darwin-$arch"
  swiftc -O -target "$triple" -o "$OUT/yap-wa-ax-darwin-$arch" main.swift
done
ls -lh "$OUT"/yap-wa-ax-darwin-*
