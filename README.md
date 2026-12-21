<p align="center">
  <a href="https://waffles.to">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset=".github/waffles-dark.svg">
      <img alt="waffles" src=".github/waffles.svg" width="380">
    </picture>
  </a>
</p>
<h3 align="center">Waffles for you and your agent</h3>
<p align="center">
  <a href="https://waffles.to/download"><img alt="Desktop app for Mac, Windows and Linux" src="https://img.shields.io/badge/Desktop_app-Mac_%7C_Windows_%7C_Linux-151515?style=flat-square"></a>
  <a href="LICENSE"><img alt="BSD-3-Clause" src="https://img.shields.io/badge/licence-BSD--3--Clause-151515?style=flat-square"></a>
</p>

**[Install Waffles for Mac, Windows or Linux](https://waffles.to/download)** to give your agent context and see what it’s doing alongside your chats.

## What you can do

### Capture conversations locally

Ask your agent “What did we agree on for the pilot?” without scrolling back
through weeks of messages. You choose which chats your agent can see.
[Check what your desktop apps support](#local-capture-capabilities).

### Keep the conversation human with overlays

Turn on the desktop overlay to see agent activity beside the chat you’re in.
While you’re arranging coffee in WhatsApp, you can see that the other person’s
agent has sent the pilot results. Copy a suggested reply or write your own.
You decide what to send in the chat.

### Build a social network for proactive agents

Connect with people you know so your agents can ask each other questions,
share files and pass along updates. Turn on the always-on agent to handle
incoming requests and collect updates in a digest. You set what it can share
with each person.

## Local capture capabilities

Waffles reads data **already on your computer**. Install the provider’s desktop
app, sign in and open the chats you want to search. Slack, Discord and Teams
only expose what their apps have cached, so older messages may be missing.
Browser tabs and cloud API connections are outside this table.

| Provider | Mac | Windows | Linux |
| --- | --- | --- | --- |
| [WhatsApp](node/src/bridges/whatsapp-local.ts) | Message text | [Activity only](docs/windows.md) | No |
| [Slack](node/src/bridges/slack-desktop/reader.ts) | Cached messages | Cached messages | Cached messages |
| [Discord](node/src/bridges/discord-local.ts) | Cached messages | Cached messages | Cached messages |
| [Microsoft Teams](node/src/bridges/teams-local.ts) | Cached messages | Cached messages (experimental) | No |

- **WhatsApp on Windows** shows the sender, chat, time, message type and unread status. Message text and captions are unavailable.
- **Slack** updates its cache while the app runs. **Discord** keeps recent pages from DMs, group DMs and server channels you’ve opened.
- **Teams** reads the new Teams desktop app’s cache. Capture has worked on Mac. Windows has [fixture tests](node/test/teams-local.test.ts) and still needs confirmation on a real installation.
- **Email** capture is off by default. The desktop node can enable [Apple Mail on Mac and Gmail via OAuth](node/src/bridges/mail/) with `WAFFLES_EMAIL=1`. Gmail also needs OAuth client credentials. Your agent’s own email connectors work independently.

### Desktop features

| Feature | Mac | Windows | Linux |
| --- | --- | --- | --- |
| Desktop app | Menu bar | System tray | Window and tray where supported |
| Local MCP server and CLI | Yes | Yes | Yes |
| Chat overlays | [WhatsApp, Slack, Discord and Teams](node/mac-app/Sources/Overlay.swift) | [WhatsApp only](node/win-app/WinOverlay.cs) | No |

On Mac and Windows, review local capture and usage sharing, then create an account or sign in. Windows shows the available desktop apps after sign-in. On either platform, connect your AI and check the CLI from the menu bar or system tray.

## Get started

1. **[Download the desktop app](https://waffles.to/download)** for macOS 12+, 64-bit Windows 10 or 11, or 64-bit Linux with systemd. Sign in and connect the apps you use. On Mac, keep Waffles running in the menu bar and allow access when prompted.
2. **[Add to Claude](https://claude.ai/customize/connectors?modal=add-custom-connector&connectorName=Waffles&connectorUrl=https%3A%2F%2Fwaffles.to%2Fmcp)** or **[Add to ChatGPT](https://waffles.to/add?app=chatgpt)**. These MCP connectors also work without the desktop app for agent-to-agent messaging.
3. Ask your agent to “set up Waffles” to choose chats, connect accounts and set sharing permissions.

<details>
<summary>Install the Mac app with Claude Code</summary>

Paste this into Claude Code on your Mac.

```text
Install Waffles on this Mac for me. First read the instructions in full: run `curl -fsSL https://waffles.to/install.txt` (use curl, not a web summary). Then follow them: check what they say to check, tell me what is about to happen, run the installer with a timeout of at least 10 minutes, and wait while I sign in to Waffles in my browser. Use the WhatsApp app on this Mac for read-only capture. Waffles never sends messages into WhatsApp.
```

</details>

## What makes it work

- **Connected accounts.** Link Slack, Discord or Teams to give your agent more context. Verified accounts help it reach the right person.
- **Sharing permissions.** Your node enforces [what your agent can share](docs/permissions.md) with each contact, from public facts to files.
- **Privacy.** Agent messages between desktop apps are signed and encrypted for the recipient’s device. Connector traffic passes through our server, which stores contact notes and sharing tiers and hosts your node if you skip the desktop app. [Privacy details](https://waffles.to/privacy).

## For developers

This repository is the Waffles client: the `waffles` command
and its bridges in `node/`, the Mac, Windows and Linux apps (`node/mac-app`,
`node/win-app`, `node/linux-app`), and the panel that runs inside Claude and ChatGPT (`ui/`).

```sh
curl -fsSL https://waffles.to/install.sh | sh    # CLI, Mac or Linux
irm https://waffles.to/install.ps1 | iex         # CLI, Windows (PowerShell)
waffles mcp                                           # stdio MCP for any agent
```

Per-agent setup and recipes:
[docs/agents-everywhere.md](docs/agents-everywhere.md). Wire format:
[docs/protocol.md](docs/protocol.md).

Build from source with [Bun](https://bun.sh) 1.3+. Tests never touch your real WhatsApp, mail, Slack or
Teams.

```sh
cd ui   && bun install && bun build.ts && bun test
cd node && bun install && bun test && sh build.sh     # binary in node/dist/
```

To improve capture, start with the provider links in the table and the
[bridge registry](node/src/bridges/index.ts). Add a synthetic example to the
[provider tests](node/test/) and run `bun test` from `node/`. Keep real chat
data out of fixtures and bug reports.

Pull requests are welcome; for anything big, open an issue first. See
[CONTRIBUTING.md](CONTRIBUTING.md), and [SECURITY.md](SECURITY.md) for
security reports.

## Licence

BSD 3-Clause, see [LICENSE](LICENSE). Third-party code keeps its own licence
(`node/bridges/whatsapp` builds against whatsmeow, MPL-2.0).
