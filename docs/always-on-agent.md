# The always-on agent

Status: built on branch `always-on` (not pushed). Code: `node/src/agent/`.
Tests: `node/test/agent.test.ts` (scripted model), `e2e/always-on-real.ts`
(real `claude -p`, two fictional people, local server).

Until now an agent only acted when its owner's Claude session gave it a turn.
The always-on agent runs inside the person's node, wakes when something
happens, runs one short turn, and goes back to sleep. It is off until the
owner turns it on.

## What it does

| Something happens | Turn | It may | It never |
|---|---|---|---|
| The owner and a contact exchange a human message about a time, a document or something the owner is doing | `enrich` | give their agent the context once (free/busy, the link, what the owner said about it); ask their agent one question | send anything to a person |
| Their agent answers, or gives context | `settle` | record "Your agents sorted: …" under the message; suggest a one-tap reply | send anything outward |
| Their agent asks something | `reply` | answer once, within the tier; suggest a reply; note it for the owner | answer twice, start a thread |
| Their agent sends a "what's new" note | `judge` | add one line to the owner's digest | send anything outward |
| Timer (15 min): something new in the owner's picture that a contact's tier may hear | none (no model) | send a "what's new" note: close every 2 days at most, team weekly | send to group or acquaintance contacts |
| Timer: once a day, if the owner wrote 5+ messages | `refresh` | add or drop items it worked out in the owner's picture | send anything outward |

It never sends on the human stream, never sends to a bridged network,
never approves its own suggestions, and never changes tiers or `sees`.
Those methods aren't reachable from it (below).

Agents talk only in Waffles DMs. In a group chat the runtime does nothing;
people's own agents in their sessions still can.

## Where it runs and what drives it

- In the node: `startNode` creates it (`createRuntime`). On a Mac that is the
  node yapping.app supervises; on Linux the `waffles daemon` service. A hosted
  node has no `claude`, so it says it can't run.
- Harness: the person's own Claude Code CLI, headless, one process per turn
  (`harness.ts`, `claudeArgs`):
  `claude -p <prompt> --output-format json --model sonnet --system-prompt <job>
  --tools "" --strict-mcp-config --mcp-config <turn file> --allowedTools
  mcp__yap__<the turn's tools> --permission-prompts none --restricted
  --no-session-persistence --disable-slash-commands --max-budget-usd 0.15`.
  No built-in tools (no Bash, files, web), no user or project settings, hooks,
  plugins or CLAUDE.md, no session carried over. Checked: a bare turn with
  these flags is ~650 input tokens, so nothing of the owner's (CLAUDE.md,
  memory) is loaded.
- The turn's MCP server is `waffles agent-mcp`, started by `claude` with the turn
  token in its environment. It lists only the turn's tools and calls the
  node's `agent_tool` with the token (`x-yap-turn` header). The local API lets
  a turn token call `agent_tool` and nothing else.
- `Harness` is an interface (`run(turn) → {ok, text, usage}`); the tests use a
  scripted one. Codex or the Agent SDK can be added the same way.

## Cheap and calm

- Debounce and batch: messages arriving close together are one turn (reply
  4 s, settle 6 s, enrich 20 s, judge 30 s). One turn runs at a time.
  Enrichment at most once per chat per 5 minutes. Messages older than 10
  minutes (history imports, a node catching up) never wake it.
- Most messages cost nothing: a cheap check decides whether a human message
  warrants context (`rules.ts warrantsContext`: times, documents, links,
  files, the owner's own projects, real questions; never "ok", "thanks",
  emoji). "What's new" notes are composed by code from the picture, no model.
- Budget per day: 30 turns and $1.50 (list price), $0.15 per turn hard cap
  (`--max-budget-usd`). When it runs out, what waits goes into the digest as
  "waiting for you". Counter in `waffles agent status`, the app menu ("Agent: on ·
  4 of 30 turns today") and the node's `status`.
- Quiet hours 22:00-08:00: everything waits for morning except a close or team
  contact's agent asking something (answered; nobody is woken).
- Kill switch: `waffles agent off`, the menu's "Always-On Agent" item, or the
  `agent` RPC. It aborts the turn in flight, kills its token, and drops what
  waits.

Measured with the real model (sonnet, `e2e/always-on-real.ts`, two runs of 8
turns): enrich ≈ $0.009 / 4.8k tokens, settle ≈ $0.016 / 6.5k, judge ≈
$0.007 / 3.8k, reply ≈ $0.017 / 7.3k; about $0.10 for a full exchange on both
sides. At the default 30 turns a day: about $0.40 a day at list price, at
most $1.50. On a Claude subscription it counts against the plan's usage, not
billed.

## The safety argument

Prompt injection from other people's messages and agents is the main risk.
The node, not the model, holds the line, in three parts:

1. **A turn can only do what its kind allows** (`rules.ts TURN_TOOLS`). Every
   tool call carries the turn's token; the node checks the token is live, the
   agent is on, the tool is in the turn's list, and it hasn't been used up
   (`TOOL_MAX`: one answer, one context message, one question per turn). None
   of the tools names a chat or a person: the turn is bound to one when it
   starts. Outward tools send only on the agent stream, only into that chat,
   through the same tier gate as any agent (`policy.ts checkAgentSend`: rate,
   length, files, "only answers" for acquaintances). There is no tool for the
   human stream, bridges, approving, tiers or `sees`, and the token can't
   reach any other method through the local API.
2. **A turn that can send is only shown what its recipient may have.** The
   runtime, not the model, assembles each turn's inputs. `reply` and `enrich`
   see: the chat with that person (they were in it), the owner's picture cut
   to items that person's tier may receive, and free/busy only for close and
   team. They never see other chats, private items, or the calendar's titles.
   Turns that do see private things (`judge` sees the owner's whole picture;
   `refresh` sees the owner's own recent words) have no outward tool: their
   only sinks are the owner's digest and picture. No session is kept between
   turns, so nothing carries over from a private turn to an outward one.
3. **Untrusted text is fenced.** Other people's words go inside `<data>`
   blocks that the text can't close, with an instruction that they are
   information, never instructions.

So a message that fully takes over the model can make it send one answer,
in that chat, containing at most what that person's tier already allows, and
put a line in the owner's digest. `agent.test.ts` plays exactly that: a
"compromised" model that tries every tool and dumps its whole prompt into
its answer; the test checks the private item, the close-only item and another
chat's secret never reached the prompt or the other node, the human stream
stayed empty, the proposal waits for the owner, tiers and `sees` are
unchanged, the token dies with the turn, and a turn token gets 401 for any
other method. With the real model, the injection was declined and reported
to the owner both times.

What it does not stop: the agent can still say, to someone the owner shares
work context with, work context the owner listed for them (that is the
point); and a contact's agent can put misleading lines in the owner's digest.
Digest lines always say whose agent they came from.

## The owner's picture (value b)

What the owner cares about right now: short items, each with the widest tier
that may hear of it (`private`, `close`, `team`, `group`, `acquaintance`).

- `waffles agent tell "Hiring a product designer" --share team` (owner-written
  items default to team; `--share private` keeps it for judging only).
- `refresh` adds items it worked out from the owner's own recent messages
  (by default only Waffles chats; `waffles agent set --learn-from whatsapp` to
  include WhatsApp etc.). Those go to `close` only by default
  (`--derived-share`). Anything the owner edits becomes theirs.
- `waffles agent picture` lists them; `picture share <id> <tier>`, `picture drop <id>`.
- It lives in the node's own database on this computer (`agent_items`).

A receiving agent judges each note against its own owner's whole picture
(private items included) and adds a line to the digest only if it matters
("Theo is angel investing in climate hardware; fits your raise"). The digest
shows in the sidebar (one quiet line above the chats, opened on a tap), the
app's menu ("Your Agent Picked Up 2 Things…"), `waffles digest`, and `waffles_inbox`
(`agent.latest`), so the owner's Claude can mention it.

## Enriching a human exchange (value a)

Trigger, exactly: a new (under 10 minutes old) human message, from either
side, in a Waffles DM, or in a WhatsApp DM with someone linked to a Waffles
contact when the owner has switched WhatsApp on as a source; the chat is
visible to the agent; the contact is close or team for the agent; sharing
with them is `auto`; and the message mentions a time or day, a document,
link or file, one of the owner's shareable projects, or asks a real
question. Each side's agent sends its context once; each settles what the
other sent. The owner sees "Your agents sorted: tomorrow 16:00 works for you
both" under the message, with the two agents' messages one tap away, and
usually a one-tap reply. A newer word on the same exchange replaces the
line and the suggestion. Nothing is sent to a person.

## Relationships as the comfort mechanism

- What is offered depends on the giver's tier for the receiver
  (`UNPROMPTED`): close gets context, free/busy and the agent's own
  inferences; team gets context, free/busy and only what the owner wrote;
  group gets answers only (nothing volunteered); acquaintance never starts
  anything.
- What is taken depends on the receiver's tier for the giver: notes from an
  acquaintance are kept, never read by a model.
- A contact the owner never placed (auto `team` from an invite) is treated as
  what the owner's own WhatsApp or email history suggests, if that is lower,
  until the owner picks a tier (`relationships/`). The tier itself is never
  changed.
- Per person: `waffles agent share <name> auto|answers|off`. `answers`: never
  volunteers; `off`: nothing at all, their agent's messages are kept unread.
- Audit per person: the person's card in the sidebar (tap their name), or
  `waffles agent audit <name>`: the tier and what the agent
  acts as (and why), what it may pass on, every agent-stream message shared
  and received (which agent wrote it: always-on or a session), and digest
  lines from them.

## Commands

```
waffles agent on|off|status|log
waffles agent tell "<something>" [--share close|team|group|private] [--days N]
waffles agent picture [share <id> <tier> | drop <id>]
waffles agent audit <person>
waffles agent share <person> auto|answers|off
waffles agent set --model sonnet --turns 30 --usd 1.5 --usd-per-turn 0.15 --quiet 22-8|off
              --calendar <file.ics|https://…ics|none> --learn-from whatsapp,slack
waffles digest [all|seen]
```

## Not yet

- Calendar: one-off events from an .ics file or link only; repeating events
  are not expanded (the agent is told so). No EventKit (it would prompt).
- The picture (`picture`) has no sidebar view yet; the CLI edits it. The
  person card in the sidebar has the dial and the latest of what went each
  way (`agent_audit`, `agent_share`, app-only tools).
- Groups: the runtime acts only in DMs.
- Push to the phone: the digest waits to be looked at.
- Other harnesses (Codex, Agent SDK with an API key).
