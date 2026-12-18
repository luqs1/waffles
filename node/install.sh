#!/bin/sh
# Waffles: install it on this Mac or Linux machine.
#   curl -fsSL https://waffles.to/install.sh | sh
#   curl -fsSL https://waffles.to/install.sh | sh -s -- --dry-run
#
# On a Mac it installs Waffles.app (in /Applications, or ~/Applications if
# that can't be written), puts a `waffles` command in ~/.yapping/bin, signs you
# in, then starts the app, now and at every login. The app runs in the menu
# bar, keeps your chats ready for your AI, and has a window with all of them.
# It reads WhatsApp from the WhatsApp app on this Mac. It never sends there
# and never links a device. Running this again updates it in place.
#
# On Linux it puts `waffles` in ~/.yapping/bin and starts it as a systemd user unit.
#
#   --dry-run      say what it would do, change nothing      (YAP_DRY_RUN=1)
#   --no-service   don't start it now or at login             (YAP_NO_SERVICE=1)
#   --no-login     don't sign in now                          (YAP_NO_LOGIN=1)
#   --no-claude    Mac: don't add Waffles to Claude Code      (YAP_NO_CLAUDE=1)
#   --no-open      Mac: don't open the window at the end      (YAP_NO_OPEN=1)
#   --from-source  Linux: run from source with Bun            (YAP_FROM_SOURCE=1)
#   --uninstall    stop it and remove the program; keeps your keys and messages
#
# YAP_SERVER (default https://waffles.to), YAP_HOME (default ~/.yapping),
# YAP_APP_DIR (Mac: the folder Waffles.app goes in), YAP_REF (the git ref
# --from-source fetches, default main).
set -eu

BASE="${YAP_SERVER:-https://waffles.to}"
# Before waffles.to answers everywhere, fall back to the old address (the same server).
if [ -z "${YAP_SERVER:-}" ] && ! curl -fsS -m 8 -o /dev/null "$BASE/healthz" 2>/dev/null; then
  BASE="https://yap.luqmaan.dev" # codemod:keep
  # Downloads come from there. YAP_SERVER is NOT set: the node makes the same
  # choice by itself (node/src/paths.ts) and keeps checking, so it moves to
  # waffles.to once that answers. Setting it would pin this install (login
  # agent, config.json) to the old address for good.
fi
DIR="${YAP_HOME:-$HOME/.yapping}"
DIR="${DIR%/}"
BIN="$DIR/bin"
REPO="https://codeload.github.com/luqs1/waffles/tar.gz"
REF="${YAP_REF:-main}"
DRY="${YAP_DRY_RUN:-}"
NO_SERVICE="${YAP_NO_SERVICE:-}"
NO_LOGIN="${YAP_NO_LOGIN:-}"
NO_CLAUDE="${YAP_NO_CLAUDE:-}"
NO_OPEN="${YAP_NO_OPEN:-}"
FROM_SOURCE="${YAP_FROM_SOURCE:-}"
UNINSTALL=""

for a in "$@"; do
  case "$a" in
    --dry-run) DRY=1 ;;
    --no-service) NO_SERVICE=1 ;;
    --no-login) NO_LOGIN=1 ;;
    --no-claude) NO_CLAUDE=1 ;;
    --no-open) NO_OPEN=1 ;;
    --from-source) FROM_SOURCE=1 ;;
    --uninstall) UNINSTALL=1 ;;
    -h | --help) sed -n '2,26p' "$0" 2>/dev/null || true; exit 0 ;;
    *) printf 'Unknown option: %s\n' "$a"; exit 1 ;;
  esac
done

say() { printf '%s\n' "$*"; }
# Run a command, or in a dry run just show it.
run() {
  if [ -n "$DRY" ]; then say "  would run: $*"; else "$@"; fi
}

OS="$(uname -s)"
case "$OS" in
  Darwin | Linux) ;;
  *) say "Sorry, Waffles runs on a Mac or Linux for now (this is $OS)."; exit 1 ;;
esac

# ── Mac: where things are, and small helpers ─────────────────────────────

# Where Waffles.app is, or should go: where it (or yapping.app, its name
# before the rename) already is; else /Applications if this account may write
# there; else ~/Applications.
mac_app_dir() {
  if [ -n "${YAP_APP_DIR:-}" ]; then printf '%s' "$YAP_APP_DIR"
  elif { [ -d /Applications/Waffles.app ] || [ -d /Applications/yapping.app ]; } && [ -w /Applications ]; then printf /Applications # codemod:keep
  elif [ -d "$HOME/Applications/Waffles.app" ] || [ -d "$HOME/Applications/yapping.app" ]; then printf '%s' "$HOME/Applications" # codemod:keep
  elif [ -w /Applications ]; then printf /Applications
  else printf '%s' "$HOME/Applications"
  fi
}

# Stop Waffles, however it was started: the launchd agent (this install's or
# an older one's; `waffles service install` writes it again), an app opened by
# hand, a node left running on its own. Only ever touches the agent, the app
# copy at $1 and the node of this $DIR.
mac_stop() {
  app="$1"
  # The launchd agent's name: dev.luqmaan.yapping for ~/.yapping; any other
  # YAP_HOME has its own (as `waffles service` names it), so stopping a second
  # node never stops the first.
  label=dev.luqmaan.yapping
  [ "$DIR" = "$HOME/.yapping" ] || label="$label.$(printf '%s' "$DIR" | shasum -a 256 | cut -c1-12)"
  plist="$HOME/Library/LaunchAgents/$label.plist"
  if [ -n "$DRY" ]; then
    say "  would stop Waffles if it is running (launchctl bootout gui/$(id -u)/$label; quit $app)"
    return 0
  fi
  launchctl bootout "gui/$(id -u)/$label" >/dev/null 2>&1 || true
  rm -f "$plist"
  pkill -f "$app/Contents/MacOS/yapping" 2>/dev/null || true
  # The node says who it is in api.json; stop that one if it is still a Waffles node.
  pid="$(sed -n 's/.*"pid":\([0-9][0-9]*\).*/\1/p' "$DIR/api.json" 2>/dev/null || true)"
  n=0
  while [ "$n" -lt 30 ]; do
    alive=""
    pgrep -f "$app/Contents/MacOS/yapping" >/dev/null 2>&1 && alive=1
    if [ -n "$pid" ] && ps -o command= -p "$pid" 2>/dev/null | grep -q 'yap daemon'; then
      alive=1
      [ "$n" -eq 4 ] && kill "$pid" 2>/dev/null || true
    fi
    [ -z "$alive" ] && break
    n=$((n + 1)); sleep 0.5
  done
}

# Other WhatsApp connections Claude already has on this Mac (names only).
# Looks at Claude Code's and Claude Desktop's settings and at running
# programs; changes nothing.
other_whatsapp() {
  for f in "$HOME/.claude.json" "$HOME/Library/Application Support/Claude/claude_desktop_config.json"; do
    [ -f "$f" ] || continue
    plutil -extract mcpServers xml1 -o - "$f" 2>/dev/null | plutil -p - 2>/dev/null \
      | sed -n 's/^  "\([^"]*\)" => {.*/\1/p' | grep -i 'whatsapp' | grep -vi 'yap' || true
  done | sort -u
  if pgrep -f 'whatsapp-bridge' >/dev/null 2>&1; then say "whatsapp-bridge (running now)"; fi
}

# ── Uninstall (either OS) ────────────────────────────────────────────────
if [ -n "$UNINSTALL" ]; then
  say "Removing Waffles from this computer..."
  if [ "$OS" = Darwin ]; then
    for APP in "$(mac_app_dir)/Waffles.app" "$(mac_app_dir)/yapping.app"; do # codemod:keep (the name before the rename)
      mac_stop "$APP"
      if [ -d "$APP" ]; then run rm -rf "$APP"; fi
    done
    # Claude Code: take back the entry this installer added (only if it is ours).
    if command -v claude >/dev/null 2>&1; then
      # Added as "waffles" now; as "yapping" before the rename.
      for name in waffles yapping; do # codemod:keep
        if claude mcp get "$name" 2>/dev/null | grep -q -e "$BIN/yap" -e "$BIN/waffles"; then
          run claude mcp remove -s user "$name" >/dev/null 2>&1 || true
          say "Removed Waffles from Claude Code."
        fi
      done
    fi
  elif [ -x "$BIN/yap" ]; then
    run "$BIN/yap" service uninstall || true
  fi
  run rm -f "$BIN/yap" "$BIN/waffles" "$BIN/yap-wa" "$BIN/yap-wa-ax"
  run rm -rf "$DIR/src"
  say ""
  say "Removed the program. Your keys and messages are still in $DIR."
  say "To delete those too (this can't be undone):  rm -rf \"$DIR\""
  say "To unlink this device from your account: $BASE/account"
  say "The PATH line in your shell profile is harmless; delete the '# Waffles' lines if you like."
  exit 0
fi

# ── Shared helpers ───────────────────────────────────────────────────────

# Put yap on PATH for new terminals, in each profile given that exists
# (the first one is created if it's missing).
add_to_path() {
  # shellcheck disable=SC2016 # $HOME and $PATH expand in the profile, not here.
  LINE='export PATH="$HOME/.yapping/bin:$PATH"'
  [ "$DIR" = "$HOME/.yapping" ] || LINE="export PATH=\"$BIN:\$PATH\""
  first=1
  for rc in "$@"; do
    if [ "$first" = 1 ] || [ -f "$rc" ]; then
      if ! grep -qs '.yapping/bin' "$rc" && ! grep -qsF "$BIN" "$rc"; then
        if [ -n "$DRY" ]; then say "  would add to $rc: $LINE"; else printf '\n# Waffles\n%s\n' "$LINE" >> "$rc"; fi
      fi
    fi
    first=0
  done
}

start_and_sign_in() {
  if [ -z "$NO_SERVICE" ]; then
    if ! run "$BIN/yap" service install; then
      say ""
      say "Waffles couldn't start itself here. Run it under whatever keeps programs"
      say "running on this machine (tmux, runit, a container's command):"
      say "  $BIN/waffles daemon"
    fi
  fi
  if [ -z "$NO_LOGIN" ]; then
    say ""
    say "Now sign in. Open the link below (a browser opens it if there's one here)."
    run "$BIN/yap" login
  fi
}

# ── Mac ──────────────────────────────────────────────────────────────────
if [ "$OS" = Darwin ]; then
  case "$(uname -m)" in
    arm64) ARCH=arm64 ;;
    x86_64)
      # An Intel shell on Apple silicon (Rosetta) should still get the native build.
      if [ "$(sysctl -n sysctl.proc_translated 2>/dev/null || echo 0)" = "1" ]; then ARCH=arm64; else ARCH=x64; fi ;;
    *) say "Sorry, this Mac's chip ($(uname -m)) isn't supported."; exit 1 ;;
  esac
  MACOS="$(sw_vers -productVersion 2>/dev/null || echo 0)"
  if [ "${MACOS%%.*}" -lt 12 ] 2>/dev/null; then
    say "Sorry, Waffles needs macOS 12 or later (this Mac has $MACOS)."
    exit 1
  fi
  APPDIR="$(mac_app_dir)"
  APP="$APPDIR/Waffles.app"
  OLDAPP="$APPDIR/yapping.app" # codemod:keep (the app's name before the rename; replaced below)
  WAS=""; { [ -d "$APP" ] || [ -d "$OLDAPP" ]; } && WAS=1
  OLD_NODE=""; [ -f "$BIN/yap" ] && [ ! -L "$BIN/yap" ] && OLD_NODE=1

  if [ -n "$WAS" ]; then say "Updating Waffles in $APPDIR (macOS $MACOS, $ARCH)..."
  else say "Installing Waffles in $APPDIR (macOS $MACOS, $ARCH)..."; fi

  # 1. Download the app to a temporary folder and check it before touching anything.
  if [ -n "$DRY" ]; then
    say "  would fetch: $BASE/dl/waffles-mac.json (the version, and each download's SHA-256)"
    say "  would fetch: $BASE/dl/Waffles-darwin-$ARCH.zip, check its SHA-256, and unpack it in a temporary folder"
  else
    TMP="$(mktemp -d "${TMPDIR:-/tmp}/waffles-install.XXXXXX")"
    trap 'rm -rf "$TMP"' EXIT
    # waffles-mac.json; a server from before the rename has only yapping-mac.json.
    curl -fsSL "$BASE/dl/waffles-mac.json" -o "$TMP/mac.json" 2>/dev/null \
      || curl -fsSL "$BASE/dl/yapping-mac.json" -o "$TMP/mac.json" \
      || { say "Couldn't download from $BASE. Check your connection and try again."; exit 1; } # codemod:keep
    FILE="$(plutil -extract "$ARCH.file" raw -o - "$TMP/mac.json" 2>/dev/null || echo "Waffles-darwin-$ARCH.zip")"
    WANT="$(plutil -extract "$ARCH.sha256" raw -o - "$TMP/mac.json" 2>/dev/null || true)"
    VERSION="$(plutil -extract version raw -o - "$TMP/mac.json" 2>/dev/null || echo '?')"
    case "$FILE" in */* | "") FILE="Waffles-darwin-$ARCH.zip" ;; esac
    say "  downloading Waffles $VERSION"
    curl -fSL --progress-bar "$BASE/dl/$FILE" -o "$TMP/app.zip"
    GOT="$(shasum -a 256 "$TMP/app.zip" | cut -d' ' -f1)"
    if [ -z "$WANT" ] || [ "$GOT" != "$WANT" ]; then
      say "The download doesn't match its checksum, so nothing was installed. Try again in a minute."
      exit 1
    fi
    ditto -x -k "$TMP/app.zip" "$TMP/new"
    # Waffles.app (a zip from before the rename holds yapping.app: same app, other name).
    [ -d "$TMP/new/Waffles.app" ] || { [ -d "$TMP/new/yapping.app" ] && mv "$TMP/new/yapping.app" "$TMP/new/Waffles.app"; } # codemod:keep
    # (Contents/MacOS/yapping is the app's executable under either name: kept so old login agents still find it.)
    [ -x "$TMP/new/Waffles.app/Contents/MacOS/yapping" ] && [ -x "$TMP/new/Waffles.app/Contents/MacOS/yap" ] || { say "The download is incomplete, so nothing was installed."; exit 1; } # codemod:keep
    # Downloaded files can carry a quarantine flag; this one came from us, checksum checked.
    xattr -dr com.apple.quarantine "$TMP/new/Waffles.app" 2>/dev/null || true
  fi

  # 2. Stop the copy that is running (an older install included). Keys,
  #    sign-in and messages live in $DIR and are not touched.
  [ -n "$OLD_NODE" ] && say "  moving your existing install into the app (your sign-in and messages stay as they are)"
  mac_stop "$APP"
  [ -d "$OLDAPP" ] && mac_stop "$OLDAPP"

  # 3. Put the app in place.
  run mkdir -p "$APPDIR" "$BIN"
  run chmod 700 "$DIR"
  if [ -n "$DRY" ]; then
    say "  would put Waffles.app in $APPDIR"
    [ -d "$OLDAPP" ] && say "  would remove $OLDAPP (Waffles.app replaces it; Full Disk Access carries over)"
  else
    rm -rf "$APP.old"
    [ -d "$APP" ] && mv "$APP" "$APP.old"
    if ! mv "$TMP/new/Waffles.app" "$APP"; then
      [ -d "$APP.old" ] && mv "$APP.old" "$APP"
      say "Couldn't write to $APPDIR. Nothing was changed."
      exit 1
    fi
    rm -rf "$APP.old"
    # The app's name before the rename: the same app (same signature, so Full Disk Access carries over).
    if [ -d "$OLDAPP" ]; then rm -rf "$OLDAPP"; fi
    /System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister -f "$APP" >/dev/null 2>&1 || true
  fi

  # 4. The `waffles` command: a link into the app, so it is always the app's version.
  #    The send helper some earlier builds fetched is removed: Waffles only reads WhatsApp.
  run rm -f "$BIN/yap" "$BIN/waffles" "$BIN/yap-wa-ax"
  run ln -s "$APP/Contents/MacOS/yap" "$BIN/yap"
  run ln -s "$APP/Contents/MacOS/yap" "$BIN/waffles" # the command's new name; yap keeps working
  # zsh is the Mac default; bash too if used.
  add_to_path "$HOME/.zshrc" "$HOME/.bash_profile"

  # 5. Sign in first, so the first read of your chats has somewhere to go.
  SIGNED_IN=""; grep -qs '"deviceToken"' "$DIR/config.json" && SIGNED_IN=1
  if [ -n "$SIGNED_IN" ]; then
    say "  already signed in on this Mac"
  elif [ -z "$NO_LOGIN" ]; then
    say ""
    say "Now sign in. A browser window opens: sign in with Google, then press \"Link this Mac\"."
    if ! run "$BIN/yap" login; then
      say ""
      say "Sign-in didn't finish, so Waffles isn't running yet. When you're ready:"
      say "  $BIN/waffles login && $BIN/waffles service install"
      exit 1
    fi
  fi

  # 6. Start the app, now and at every login. It runs the node.
  if [ -z "$NO_SERVICE" ]; then
    if [ -n "$DRY" ]; then
      say "  would run: $BIN/waffles service install   (starts Waffles.app now and at every login)"
    else
      "$BIN/yap" service install >/dev/null
      # Give it a moment to come up and reach the server, so the status below is the real one.
      n=0
      while [ "$n" -lt 40 ]; do
        "$BIN/yap" status 2>/dev/null | grep '^Node:' | grep -v 'not running' | grep -qv 'not connected' && break
        n=$((n + 1)); sleep 0.5
      done
    fi
    if [ -z "$NO_OPEN" ]; then
      if [ -n "${YAP_HOME:-}" ]; then run open --env "YAP_HOME=$DIR" "$APP"; else run open "$APP"; fi
    fi
  fi

  # 7. Claude Code, if it is here: add Waffles's tools, by absolute path.
  CLAUDE_LINE="claude mcp add -s user waffles -- $BIN/waffles mcp"
  ADDED=""
  if [ -z "$NO_CLAUDE" ] && command -v claude >/dev/null 2>&1; then
    if [ -n "$DRY" ]; then
      say "  would run (unless Claude Code already has Waffles): $CLAUDE_LINE"
    elif claude mcp get waffles >/dev/null 2>&1 || claude mcp get yapping >/dev/null 2>&1; then # codemod:keep (installed before the rename)
      ADDED=had
    elif claude mcp add -s user waffles -- "$BIN/waffles" mcp >/dev/null 2>&1; then
      ADDED=now
    fi
  fi

  say ""
  if [ -n "$DRY" ]; then say "Dry run: nothing was changed."
  elif [ -n "$WAS" ]; then say "Waffles is updated."
  else say "Waffles is installed."; fi
  if [ -z "$DRY" ]; then "$BIN/yap" status 2>/dev/null | sed 's/^/  /' || true; fi
  say ""
  if [ -n "$DRY" ]; then say "What you would have:"; else say "What you have now:"; fi
  say "  Waffles.app   in $APPDIR. It runs in the menu bar and starts when you log in."
  say "                Open it to see all your chats in one window."
  say "  waffles       the command, at $BIN/waffles (on your PATH in new terminal windows)."
  say ""
  say "What it reads: your WhatsApp chats, from the WhatsApp app on this Mac. They are"
  say "kept on this Mac, in $DIR. It never sends to WhatsApp and never links a device."
  say "Your AI sees a chat when it reads it through Waffles's tools."
  MAJOR="${MACOS%%.*}"
  if [ "$MAJOR" -ge 27 ] 2>/dev/null; then
    say ""
    say "One step is left, and Waffles's window walks you through it: macOS keeps other"
    say "apps' data private until you allow it, once, in System Settings > Privacy &"
    say "Security > Files & Folders > Waffles > WhatsApp. Nothing else asks."
  elif [ "$MAJOR" -ge 15 ] 2>/dev/null; then
    say ""
    say "One step is left, and Waffles's window walks you through it: switch Waffles on in"
    say "System Settings > Privacy & Security > Full Disk Access. Without it, this version"
    say "of macOS asks \"Waffles would like to access data from other apps\" every time"
    say "Waffles starts; with it, never. Waffles reads nothing from WhatsApp until you choose."
  fi
  # Claude Desktop's Waffles extension, if an older one is installed: it read
  # WhatsApp itself, so macOS asked about it at every Claude start. Newer ones
  # only talk to this app. Look, and say; nothing of Claude's is changed.
  EXT="$HOME/Library/Application Support/Claude/Claude Extensions/local.mcpb.luqmaan.yapping/server/yap"
  if [ -z "$DRY" ] && [ -x "$EXT" ] && ! "$EXT" capabilities 2>/dev/null | grep -q one-reader; then
    say ""
    say "Claude Desktop has an older Waffles extension. It reads WhatsApp by itself, so"
    say "macOS asks about it every time Claude starts. Update it: $BASE/add (Claude Desktop"
    say "tab), then restart Claude. The new one only talks to this app."
  fi
  say ""
  case "$ADDED" in
    now)
      say "Claude Code: added, for every project, with"
      say "  $CLAUDE_LINE"
      say "Start a new Claude Code session and ask \"what's new in my chats?\". (Undo: claude mcp remove -s user waffles)" ;;
    had)
      say "Claude Code already has Waffles (see: claude mcp get waffles). Nothing changed there." ;;
    *)
      say "To use it from Claude Code, run this once:"
      say "  $CLAUDE_LINE"
      say "Claude Desktop or claude.ai instead: $BASE/add" ;;
  esac
  OTHERS="$(other_whatsapp 2>/dev/null || true)"
  if [ -n "$OTHERS" ]; then
    say ""
    say "Heads up: Claude on this Mac already has another WhatsApp connection:"
    printf '%s\n' "$OTHERS" | sed 's/^/  /'
    say "Waffles doesn't use it or need it. Waffles reads the WhatsApp app's own data on"
    say "this Mac; it doesn't link a device and can't send. With both switched on, Claude"
    say "has two WhatsApp sources and may use either. Keep the other one only if you want"
    say "Claude to send WhatsApp messages through it. Nothing of yours was changed."
  fi
  exit 0
fi

# ── Linux ────────────────────────────────────────────────────────────────
case "$(uname -m)" in
  x86_64 | amd64) ARCH=x64 ;;
  aarch64 | arm64) ARCH=arm64 ;;
  *) say "Sorry, this machine's chip ($(uname -m)) isn't supported. x86_64 and arm64 are."; exit 1 ;;
esac

# The published binaries need glibc. On musl (Alpine) run from source.
if [ -f /etc/alpine-release ] || (ldd --version 2>&1 | grep -qi musl); then
  [ -n "$FROM_SOURCE" ] || say "This system uses musl, so Waffles will run from source with Bun."
  FROM_SOURCE=1
fi

say "Installing Waffles for Linux ($ARCH) in $DIR..."
run mkdir -p "$BIN"
run chmod 700 "$DIR"

# Is there a published binary for this machine? (A one-byte read, so a dry run can ask too.)
has_binary() { curl -fsS -r 0-0 -o /dev/null "$BASE/dl/yap-linux-$ARCH" 2>/dev/null; }

if [ -z "$FROM_SOURCE" ] && has_binary; then
  run curl -fsSL "$BASE/dl/yap-linux-$ARCH" -o "$BIN/yap.download"
  run chmod +x "$BIN/yap.download"
  run mv -f "$BIN/yap.download" "$BIN/waffles"
  run ln -sf waffles "$BIN/yap" # the old name keeps working (and older service units point at it)
  # The sidebar `waffles open` shows, if the server publishes it. Optional.
  if [ -n "$DRY" ]; then
    say "  would fetch (optional): $BASE/dl/ui/sidebar.html"
  elif curl -fsSL "$BASE/dl/ui/sidebar.html" -o "$DIR/ui.download" 2>/dev/null; then
    mkdir -p "$DIR/ui" && mv -f "$DIR/ui.download" "$DIR/ui/sidebar.html"
  else
    rm -f "$DIR/ui.download"
  fi
else
  # No binary for this machine yet: run the same code from source with Bun.
  [ -n "$FROM_SOURCE" ] || say "No published Linux binary for $ARCH on $BASE yet; running from source with Bun instead."
  BUN="$(command -v bun 2>/dev/null || true)"
  [ -n "$BUN" ] || { [ -x "$HOME/.bun/bin/bun" ] && BUN="$HOME/.bun/bin/bun"; } || true
  if [ -z "$BUN" ]; then
    say ""
    say "Running from source needs Bun (https://bun.sh). Install it, then run this again:"
    say "  curl -fsSL https://bun.sh/install | bash"
    exit 1
  fi
  command -v tar >/dev/null 2>&1 || { say "Running from source needs tar."; exit 1; }
  SRC="$DIR/src"
  say "Fetching the source ($REF) into $SRC..."
  if [ -n "$DRY" ]; then
    say "  would run: curl -fsSL $REPO/$REF | tar -xz --strip-components=1 -C $SRC"
  else
    rm -rf "$SRC.new" && mkdir -p "$SRC.new"
    curl -fsSL "$REPO/$REF" | tar -xz --strip-components=1 -C "$SRC.new"
    rm -rf "$SRC" && mv "$SRC.new" "$SRC"
  fi
  run sh -c "cd '$SRC/node' && '$BUN' install --production --frozen-lockfile >/dev/null"
  # The sidebar `waffles open` shows. Optional: the node works without it.
  if [ -n "$DRY" ]; then
    say "  would build the sidebar: cd $SRC/ui && bun install && bun build.ts"
  elif ! (cd "$SRC/ui" && "$BUN" install --frozen-lockfile >/dev/null 2>&1 && "$BUN" build.ts >/dev/null 2>&1); then
    say "(Couldn't build the sidebar; Waffles works without it.)"
  fi
  if [ -n "$DRY" ]; then
    say "  would write $BIN/waffles: exec $BUN $SRC/node/src/cli.ts \"\$@\""
  else
    printf '#!/bin/sh\n# Waffles, from source (install.sh --from-source)\nexec "%s" "%s" "$@"\n' "$BUN" "$SRC/node/src/cli.ts" > "$BIN/yap.download"
    chmod +x "$BIN/yap.download"
    mv -f "$BIN/yap.download" "$BIN/waffles"
    ln -sf waffles "$BIN/yap"
  fi
fi
# The WhatsApp bridge isn't published for Linux yet: build node/bridges/whatsapp
# yourself and put it at ~/.yapping/bin/yap-wa (source: github.com/luqs1/waffles).

add_to_path "$HOME/.bashrc" "$HOME/.zshrc" "$HOME/.profile"
start_and_sign_in

say ""
if [ -n "$NO_SERVICE" ]; then
  say "Installed. Start the node with:  $BIN/waffles daemon"
else
  say "All set. Waffles runs in the background:  waffles status"
fi
say "Use it from your agents:  claude mcp add -s user waffles -- waffles mcp"
say "                          codex mcp add waffles -- waffles mcp"
say "(Open a new terminal first so it can find 'waffles'. fish: fish_add_path $BIN)"
