#!/bin/sh
# Compile the node into one binary per platform, in node/dist/.
#   sh build.sh            → dist/yap-darwin-{arm64,x64}, dist/yap-linux-{x64,arm64},
#                            dist/yap-windows-x64.exe (+ dist/yap-wa-darwin-* when Go is here)
#   sh build.sh darwin     → only the Mac binaries
#   sh build.sh linux      → only the Linux binaries
#   sh build.sh windows    → only the Windows binary, the tray app and Waffles-setup.exe
#                            (with the .NET SDK, or YAP_WIN_BUILD_HOST=<ssh host with it>), and
#                            dist/waffles-windows.json (= yapping-windows.json): versions and
#                            SHA-256s, which install.ps1 checks
# Windows on Arm runs the x64 build. The console-less copy the node runs as
# at login (yapd.exe) is made from yap.exe on the machine (src/service.ts).
# Bun cross-compiles every target from any machine. Publish them by copying
# to the server's $YAP_DATA/dl/ (served at /dl/<name>, which install.sh fetches).
# The Mac app (Waffles.app, what install.sh puts on a Mac) is its own step: sh mac-app/build.sh.
set -eu
cd "$(dirname "$0")"
ONLY="${1:-all}"
bun install --frozen-lockfile >/dev/null 2>&1 || bun install >/dev/null
mkdir -p dist
for target in darwin-arm64 darwin-x64 linux-x64 linux-arm64; do
  case "$ONLY" in all | "${target%-*}") ;; *) continue ;; esac
  echo "building dist/yap-$target"
  bun build src/cli.ts --compile --minify --target="bun-$target" --outfile="dist/yap-$target"
  # The command is waffles; the file keeps its old name (installers and /dl/ use it) and waffles links to it.
  ln -sf "yap-$target" "dist/waffles-$target"
done
case "$ONLY" in all | windows)
  echo "building dist/yap-windows-x64.exe"
  bun build src/cli.ts --compile --minify --target=bun-windows-x64 --outfile=dist/yap-windows-x64.exe
  VERSION="$(sed -n "s/^export const VERSION = '\(.*\)'.*/\1/p" src/node.ts)"
  SHA="$(shasum -a 256 dist/yap-windows-x64.exe 2>/dev/null || sha256sum dist/yap-windows-x64.exe)"
  # The tray app and the setup (node/win-app, C#): dist/win-app/, dist/waffles-windows-app.zip
  # and dist/Waffles-setup.exe. Needs the .NET SDK here, or on YAP_WIN_BUILD_HOST (an ssh host
  # that has it; the sources and yap.exe are copied there and the results back).
  APP=""
  rm -rf dist/win-app dist/waffles-windows-app.zip dist/yapping-windows-app.zip dist/Waffles-setup.exe
  if command -v dotnet >/dev/null 2>&1; then
    sh win-app/build.sh >/dev/null
  elif [ -n "${YAP_WIN_BUILD_HOST:-}" ]; then
    R="/tmp/waffles-win-build-$$"
    ssh "$YAP_WIN_BUILD_HOST" "rm -rf $R && mkdir -p $R/node/dist"
    COPYFILE_DISABLE=1 tar --no-xattrs -cf - --exclude 'setup/bin' --exclude 'setup/obj' --exclude 'bin' --exclude 'obj' win-app | ssh "$YAP_WIN_BUILD_HOST" "tar -xf - -C $R/node"
    scp -q dist/yap-windows-x64.exe "$YAP_WIN_BUILD_HOST:$R/node/dist/"
    ssh "$YAP_WIN_BUILD_HOST" "cd $R/node && sh win-app/build.sh >/dev/null && tar -cf - -C dist win-app Waffles-setup.exe" | tar -xf - -C dist
    ssh "$YAP_WIN_BUILD_HOST" "rm -rf $R"
  else
    echo "skipping the Windows tray app and setup: needs the .NET SDK (or YAP_WIN_BUILD_HOST)"
  fi
  if [ -f dist/win-app/WafflesApp.exe ]; then
    (cd dist/win-app && zip -qr ../waffles-windows-app.zip .)
    ASHA="$(shasum -a 256 dist/waffles-windows-app.zip 2>/dev/null || sha256sum dist/waffles-windows-app.zip)"
    APP=",\"app\":{\"file\":\"waffles-windows-app.zip\",\"sha256\":\"${ASHA%% *}\"}"
  fi
  if [ -f dist/Waffles-setup.exe ]; then
    SSHA="$(shasum -a 256 dist/Waffles-setup.exe 2>/dev/null || sha256sum dist/Waffles-setup.exe)"
    APP="$APP,\"setup\":{\"file\":\"Waffles-setup.exe\",\"sha256\":\"${SSHA%% *}\"}"
  fi
  # waffles-windows.json, and the same under its name from before the rename.
  printf '{"version":"%s","x64":{"file":"yap-windows-x64.exe","sha256":"%s"}%s}\n' "$VERSION" "${SHA%% *}" "$APP" > dist/waffles-windows.json
  cp dist/waffles-windows.json dist/yapping-windows.json
  ;;
esac
# The helper that sends through the WhatsApp app (Swift) is not part of what
# we publish: Waffles only reads WhatsApp. Build it on purpose, for
# development, with YAP_BUILD_WA_AX=1 → dist/yap-wa-ax-darwin-{arm64,x64}.
if [ "${YAP_BUILD_WA_AX:-}" = 1 ] && [ "$ONLY" != linux ] && command -v swiftc >/dev/null 2>&1 && [ "$(uname -s)" = Darwin ]; then
  sh bridges/whatsapp-local/build.sh
fi
# The WhatsApp sidecar (Go, cgo) for the Mac, if Go is here: dist/yap-wa-darwin-{arm64,x64}.
# Linux builds of it aren't published yet (cgo needs a Linux C toolchain), and
# there is none for Windows: Waffles doesn't link a device there either.
if [ "$ONLY" = linux ] || [ "$ONLY" = windows ]; then
  :
elif command -v go >/dev/null 2>&1 && [ "$(uname -s)" = Darwin ]; then
  sh bridges/whatsapp/build.sh
else
  echo "skipping yap-wa (WhatsApp sidecar): needs Go on a Mac"
fi
# Copy the built sidebar beside the binaries, if the UI has been built.
if [ -f ../ui/dist/sidebar.html ]; then
  mkdir -p dist/ui && cp ../ui/dist/sidebar.html dist/ui/sidebar.html
fi
ls -lh dist/yap-darwin-* dist/yap-linux-* dist/yap-windows-* dist/yap-wa-darwin-* 2>/dev/null || true
