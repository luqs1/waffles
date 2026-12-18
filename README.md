# Waffles client

This is the open-source client for [Waffles](https://waffles.to): the part that
runs on your computer. It reads the conversations you choose (WhatsApp, Slack,
Teams, email) on your own machine, keeps your messages and device keys there,
and gives your AI agent tools to use them.

The client handles your private data, so you can read every line of it here.
The Waffles network service it connects to (accounts, contacts, relaying,
reputation) is run by us and is not part of this repository.

## What's here

| Folder | What it is |
|---|---|
| `node/` | The `waffles` command (alias `yap`): the local node, bridges, local MCP server, installers, the Mac app (`node/mac-app`) and the Windows tray app (`node/win-app`) |
| `ui/` | The sidebar: one HTML file that runs inside Claude, ChatGPT and other MCP hosts, and in the desktop app |
| `shared/` | Code the node and the sidebar share |
| `plugins/` | Plugins for Claude Code, opencode and pi |
| `docs/` | Protocol, permissions, and how to use it from other agents |

## Install

Most people should start at **https://waffles.to** and add Waffles to Claude or
ChatGPT from there. To install the desktop app from a terminal:

```sh
curl -fsSL https://waffles.to/install.sh | sh             # Mac or Linux
irm https://waffles.to/install.ps1 | iex                    # Windows (PowerShell)
```

Claude Code plugin:

```
/plugin marketplace add luqs1/waffles
/plugin install yapping@yapping
```

## Build and test

You need [Bun](https://bun.sh) 1.3 or later (and Go only for the WhatsApp
device bridge in `node/bridges/whatsapp`).

```sh
cd ui   && bun install && bun build.ts && bun test
cd node && bun install && bun test
cd node && sh build.sh            # the binary, in node/dist/
```

The tests never touch your real WhatsApp, mail, Slack or Teams, and never open
a browser (`node/test/setup.ts`).

## How this repository is made

Development happens in a private repository that also holds the network
service. This repository is exported from it; each commit here says which
export it came from. Pull requests are welcome: we apply them upstream and
they come back in the next export, with your authorship kept.

## Licence

BSD 3-Clause, see [LICENSE](LICENSE). Third-party code keeps its own licence
(for example `node/bridges/whatsapp` builds against whatsmeow, MPL-2.0).
