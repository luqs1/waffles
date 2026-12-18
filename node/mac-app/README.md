# yapping.app

The Mac app: what `install.sh` puts on a Mac. It is the thing that runs all
the time, so it is the thing macOS names: in Login Items, in the privacy
settings, in the Dock when its window is open.

```
yapping.app/Contents/
  MacOS/yapping              the app (Swift, AppKit + WebKit; universal)
  MacOS/yap                  the node (the Bun binary for that chip)
  Resources/ui/sidebar.html  the page the window shows
  Resources/AppIcon.icns
```

## What it does

- **Runs the node.** It starts `yap daemon` as its child, restarts it if it
  stops (2 s, doubling to 30 s), and stops it when the app quits. If a node
  for the same `YAP_HOME` is already running that it didn't start, it leaves
  it alone and says so in the menu.
- **A window with every chat.** The node's own page (`http://127.0.0.1:<port>/`,
  the same sidebar Claude shows, in its full layout: chat list beside the open
  chat) in a web view under a transparent title bar. Links to anywhere else
  open in the browser. Closing the window leaves the app in the menu bar.
- **A menu-bar item.** Who is signed in, connected or not, what WhatsApp is
  doing; Open yapping, Pause / Resume, Start at Login, updates, Quit.
- **The one reader of WhatsApp.** Only its node reads WhatsApp's files; every
  other `yap` asks it. Full Disk Access is asked for once, with the reason, before
  anything is read. See below.
- **Updates itself.** See below.

It starts at login through a launchd agent that `yap service install` writes
(`node/src/service.ts`): the agent runs `Contents/MacOS/yapping --background`.
One app runs per `YAP_HOME`; opening it again shows the first one's window.

## Build

Needs Apple's Command Line Tools (`swiftc`, `codesign`, `iconutil`) and Bun.
No Xcode.

```sh
sh node/mac-app/build.sh
```

gives, in `node/dist/`:

```
mac-app/arm64/yapping.app      mac-app/x64/yapping.app
yapping-darwin-arm64.zip       yapping-darwin-x64.zip      (about 23 and 26 MB)
yapping-mac.json               version, build number, sizes and SHA-256s
```

It always recompiles the node first, so a bundle never carries a `yap` older
than the source. The build number is the time (`YYYYMMDDHHMM`), or `YAP_BUILD`.

**Publish** by copying the two zips and `yapping-mac.json` to the server's
`$YAP_DATA/dl/`. The installer and the app's updater both read
`/dl/yapping-mac.json`. Copy the zips first and the JSON last.

## Signing

macOS remembers a permission against the app's signature, not its name or
path. An ad-hoc signature is the hash of that one build, so every update would
be a stranger and lose Full Disk Access. A certificate gives every build one
identity. It does not have to be one Apple issued, or one anybody trusts: it
only has to stay the same. `signing.sh` decides:

| `YAP_SIGN_ID` | Signed with | Designated requirement |
|---|---|---|
| unset (default) | a self-signed certificate "yapping", made on first build and kept with its key in `~/.config/yapping-signing` (`YAP_SIGN_DIR`) | `identifier "dev.luqmaan.yapping" and certificate root = H"…"`: the same for every build |
| `-` | ad-hoc | `cdhash H"…"`: new every build; permissions reset. For throwaway builds only |
| `Developer ID Application: … (TEAMID)` | a real Developer ID, hardened runtime; add `YAP_NOTARY_PROFILE` to notarize and staple | Apple's, tied to the team |

**Back up `~/.config/yapping-signing`.** Lose it and the next build has a new
identity: every user's Full Disk Access switch stops matching (they must
remove yapping from the list and add it again), and installed apps refuse the
update (they only take one signed by the same certificate) until the install
line is run again.

What the self-signed identity does and does not do:

- It keeps privacy permissions across updates. Checked in `tccd`'s log on
  macOS 26.6: the stored requirement names the certificate, and a different
  build signed with it matches.
- It runs on other people's Macs without the certificate being installed or
  trusted there: the signature is valid and satisfies its own requirement with
  the certificate in no keychain.
- It does **not** satisfy Gatekeeper. That only matters for a copy with the
  quarantine flag, which a browser download gets and a `curl` download does
  not. The installer uses `curl`, so nothing is asked. A zip downloaded in a
  browser and double-clicked would be refused ("unidentified developer"). A
  Developer ID with notarization is the fix for that, not a requirement for
  the install line.
- Login Items shows the app's name and icon because the agent names the app
  (`AssociatedBundleIdentifiers`). Without a team identifier macOS may still
  label it as from an unidentified developer.

**Moving to a Developer ID later** changes the identity once. To let installed
apps follow, ship one last build signed the old way with
`YAP_NEXT_SIGNER='anchor apple generic and certificate leaf[subject.OU] = "TEAMID"'`:
the updater accepts an update that satisfies either its own requirement or
that one. Then build with `YAP_SIGN_ID`. People will have to switch Full Disk
Access on once more (new identity), and never again.

## Permissions

WhatsApp for Mac keeps its messages in a group container
(`~/Library/Group Containers/group.net.whatsapp.WhatsApp.shared`).

| macOS | What reading it takes |
|---|---|
| 12, 13, 14 | Nothing. (Group containers are protected from macOS 15; 14 protects only `~/Library/Containers`.) |
| 15 to 26 | macOS asks *"yapping" would like to access data from other apps* (Don't Allow / Allow), showing our `NSAppDataUsageDescription`. The answer lasts only for that run of the program that asked (macOS 15 release notes: "that consent applies only for the duration of that app instance"), so it is asked again at every login and update. **Full Disk Access** is the lasting answer. |
| 27 and later | Nothing is asked: reading another team's container is denied until the person allows it, once, under Privacy & Security › **Files & Folders** (macOS 27 release notes). Full Disk Access also works, but 27.3 turned it into a long warning walk, and apps can no longer open the privacy database. |

Checked on macOS 26.6 in `tccd`'s log: the request is made in the name of the
*responsible* program. For the app and its child node that is
`dev.luqmaan.yapping`; for a `yap` started by Claude Desktop (which disclaims
responsibility for what it starts) it is that `yap`; for a `yap` started by a
terminal it is the terminal. Every new responsible program is a new question.
Not yet checked live: that switching Full Disk Access on silences it for the
app's child (Apple and Apple's forum staff say children inherit), and whether
a node restarted inside one run of the app is asked again.

### One reader

Only the node this app runs reads WhatsApp's files (`node/src/mac.ts`; the
app marks it with `YAP_APP`). Every other `yap` on the Mac (Claude Code's and
Claude Desktop's `yap mcp`, the CLI, a bare `yap daemon`) talks to that node
over the local API, starts the app if it isn't running (`launchctl kickstart`
of its login agent, else `open -g -j -a yapping --args --background`), and
never runs a node of its own while the app is installed. A node that isn't
the app's (Claude Desktop's extension on a Mac without the app) runs yapping's
own chats and reports WhatsApp as `wa_needs_app`, reading nothing.

### Asking once

- On 15–26, until the person has chosen, the app starts its node with
  `YAP_WA_HOLD=1`: the node reads nothing from WhatsApp and reports
  `wa_needs_access`. Once they are signed in (the moment WhatsApp could start
  coming in) the app opens its walk-through: **Open Privacy Settings**, **Ask
  Each Time Instead** (then macOS's own question, now and at every start), or
  **Not Now** (stays in the menu). With Full Disk Access already on, or on
  macOS 12–14 and 27+, there is no hold.
- The app's icon in that window can be dragged into the Full Disk Access list
  (15–26; 27.3 removed drag-and-drop there). Usually it is already listed,
  switched off: looking for Full Disk Access opens the privacy database, and
  that attempt is what lists an app.
- It looks for Full Disk Access in a way that cannot prompt (opening the
  privacy database, which only Full Disk Access allows), from a fresh child
  process, every few seconds while the window is open and whenever the person
  comes back to yapping. When the switch goes on it restarts the node; if the
  node is still refused, it starts the whole app again (once), so macOS judges
  a fresh process. If System Settings quits yapping to apply the switch, yapping
  starts again by itself.
- On 27+, where the database is closed to apps, the node's status says whether
  it can read; coming back to yapping from System Settings restarts the node
  (no question is asked there).
- It opens the walk-through by itself only then, when macOS refused the read
  (once per run), and once ever when it reads but macOS will keep asking
  (not for someone who chose Ask Each Time). Otherwise it is a menu item.

`yapping --probe` prints `{"fullDiskAccess":…}` for whoever is responsible for
the process (run from a terminal, that is the terminal).

## Updates

Every six hours (and a minute after launch) the app fetches
`<server>/dl/yapping-mac.json`. If its `build` is higher than the app's, it
downloads the zip for this chip to a temporary folder and checks, before
touching anything: size and SHA-256 from the manifest; that it is
`dev.luqmaan.yapping`, sealed and intact; and that it satisfies the running
app's own designated requirement, so a server that has been taken over cannot
hand out someone else's app (with an ad-hoc build there is no signer to match,
and only the first two are checked). Then it renames the old bundle aside,
renames the new one into place, and starts again: under launchd by exiting
with a failure status (the agent restarts it), otherwise with `open`.

With **Update Automatically** on (the default) that happens while the window
is closed; otherwise the menu says **Restart to Update**. If the app's folder
can't be written the menu says to run the install line again, which always
works. `kill -USR1 <pid>` makes it look and install now.

## Flags

```
yapping                 open the window
yapping --background    menu bar only (how login starts it)
yapping --probe         does yapping have Full Disk Access? (never prompts)
yapping --version
yapping --check-update <yapping.app>          would the updater accept this bundle?
yapping --snapshot <url> <png> [w h]          picture of the window showing a page
yapping --snapshot-guide choose|blocked|every <png>  picture of the Full Disk Access walk-through
yapping --render-guide choose|blocked|every <png>    the same, drawn off screen (no window shown, no screen capture)
```

`YAP_HOME`, `YAP_PORT` and `YAP_SERVER` mean what they mean to `yap`.
