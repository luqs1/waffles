# A tier suggestion from your WhatsApp history

Every contact has a tier you set by hand (`relationships-and-groups.md`). Your
WhatsApp history already says most of what the tier should be. The node on your
Mac reads the WhatsApp app's own database, works out how well you know each
person, and offers a tier with reasons you can read. It is advice: it never
sets a tier. You accept it in the tier picker, which calls `set_tier` like any
other pick.

Status: built on branch `wa-relationships`. Code: `node/src/relationships/`
(`whatsapp.ts` reads, `score.ts` decides, `index.ts` matches a contact and
serves the node). Tests: `node/test/relationships.test.ts` on a made-up
database (`node/test/fake-wa-db.ts`). To look at your own:
`cd node && bun run src/relationships/report.ts`.

## 1. What is read

`~/Library/Group Containers/group.net.whatsapp.WhatsApp.shared/`, opened
read-only (`query_only`), on this Mac, by the node. Nothing is sent anywhere.

| File | Used for |
|---|---|
| `ChatStorage.sqlite` | Who wrote when in which chat (`ZWAMESSAGE`: date, from-me, type, chat, group member; **not** `ZTEXT`), chats (`ZWACHATSESSION`), group members, mutes, mentions |
| `ContactsV2.sqlite` | Saved contacts: name, phone, and the `@lid` for the same person |
| `CallHistory.sqlite` | Calls seen on this Mac: who, when, answered, how long |
| `Biz/Biz.sqlite` | Which numbers are WhatsApp Business profiles |

Things that turned out to matter:

- **One person, two ids.** A person is `<phone>@s.whatsapp.net` in some places
  and `<id>@lid` in others. `ContactsV2` pairs them for saved contacts, and each
  direct chat's `ZCONTACTIDENTIFIER` holds the *other* id, which pairs them for
  unsaved ones. Group members are nearly all `@lid`. Everything is keyed by the
  phone jid when known.
- **Replies.** `ZPARENTMESSAGE` is almost never filled in. The reply link is in
  the media item's metadata blob (a protobuf): field 6 is the jid of the quoted
  author. The reader pulls that one field. That gives "you reply to each other
  in groups", the honest version of "you share a group".
- **Who am I.** The own number is in the app's preferences (`OwnJabberID`); the
  own `@lid` is not, so it is inferred: the jid that people in two or more
  direct chats quote when they reply to you.
- **History is short.** This Mac's database starts when the app was installed
  and synced: here about ten months, not the life of the account. The reader
  reports its window and every reason is worded against it ("36 of the last 43
  weeks"), never "for four years". With under 12 weeks nobody is suggested
  `close` and confidence is capped.
- **Calls** come from two places: `CallHistory` (outcome, duration, recent
  months only) and call notices in the chat itself (message type 59, further
  back). A call in both counts once. Durations are only known for calls taken
  on this Mac, so the scorer counts calls and treats minutes as a bonus fact.

## 2. Signals

Per person (`WaPerson` in `whatsapp.ts`):

| Signal | Honest? |
|---|---|
| **Weeks you both wrote** (`twoWayWeeks`) | The best single one. A burst scores 1; flooding one way scores 0 |
| Messages each way, the smaller of the two | Good. Using the minimum stops a one-sided talker looking close |
| Calls, and weeks with a call | Strong. People call the ones they are close to. Catches the relative you ring rather than text |
| Last week you both wrote; last 90 days against the 90 before | Needed, or old bursts look current |
| Small groups (≤ 12) you both post in | Good: a shared circle. Counted only if you are still in the group |
| Replies to each other in groups | Good at any group size: you have actually talked |
| Sharing a group at all | Weak. Size decides: ≤ 50 is `group`, above that is nothing (matches `policy.ts` `BIG_GROUP`) |
| Saved contact | Mild. Lowers confidence when missing; never raises a tier |
| Weekday working hours share | A hint only: flags a strong tie that looks like work |
| Who starts, how fast each side replies, conversations left unanswered | Computed and shown in the report. Used lightly (one reason line); they vary too much with temperament to gate on |
| Business profile; they write and you never answer | Reliable *down*-signals: delivery firms, shops, OTP senders |
| Archived or muted | Lowers confidence on a high tier |

Left out on purpose: message text, read receipts, profile photos, "last seen",
status views, group names.

## 3. The scorer

Deterministic rules, no model (`score.ts`). Cut-offs are taken from your own
history where that is sturdier than a fixed number, each with a floor:

| Cut-off | Rule | On the first real run |
|---|---|---|
| sustained | 40% of the weeks of history, at least 12 | 18 of 43 weeks |
| heavy | 95th percentile of messages-each-way among your two-way chats, at least 40 | 128 |
| calls | 75th percentile among people you have any call with, at least 3 | 5 |
| team weeks | 80th percentile of two-way weeks, at least 4 | 4 |
| team volume | median messages-each-way, at least 10 | 10 |

- **close**: sustained (or at least 12 weeks covering 80% of the time since you
  met, with heavy volume *and* calls), reasonably two-way, and two of: heavy,
  calls, two shared small circles. It must also be alive (both wrote in the
  last 45 days, not collapsing). If it has gone quiet it becomes `team` and
  says so. If it is nearly all weekday working hours with no calls it becomes
  `team` and says so. Close is hard to reach on purpose: it lets an agent share
  freely, so a wrong `close` costs more than a wrong `team`.
- **team**: a real two-way direct chat (team weeks and volume) backed by one
  more sign (a call, a shared active group, replies, or volume), or regular
  calls with few messages. How long it may stay quiet depends on how much there
  was: two weeks of grace per week you talked, between two months and a year.
- **group**: no real direct chat, but a shared group of up to 50, or replies to
  each other in any group. A faded direct chat with a shared small group lands
  here too.
- **acquaintance**: big groups only, one-offs, one-way, businesses, bursts.

Confidence (0–1, shown as high/medium/low) comes from how far past the lines
the person is, less for an unsaved number, an archived chat, short history, or
a match made by name.

The tiers are treated as a ladder of trust. WhatsApp cannot tell a co-founder
from a sibling, so `close` here means "one of your handful", and `team` means
"someone you really know", whether or not you work together.

### First real run (one account, 43 weeks, 189k messages)

902 people profiled (506 with a direct chat, 396 known from a small group or
replies), plus 21,359 who only appear in bigger groups. Read and scored in
about 1.1 s.

| Tier | People | Shape |
|---|---|---|
| close | 10 | 18–43 two-way weeks, 9–60 calls each, or one 14-week daily chat with 170 minutes of calls |
| team | 55 | 3–26 two-way weeks; 12 flagged quiet, 6 flagged work-hours |
| group | 440 | shared group ≤ 50, mostly no direct chat; 16 faded direct chats |
| acquaintance | 397 | 33 businesses, 75 one-way, the rest light or big-group-only |

What changed after looking at it:

1. Fading was a flat 90 days. A 12-week, 368-message chat that had been quiet
   since August dropped to `group` while the two were still replying to each
   other in groups. Grace now scales with depth; quiet-but-within-grace
   stays `team` at lower confidence with "Quiet since August" as a reason.
2. Four weeks and 33 messages was enough for `team`. Just-over-the-line chats
   now need one more sign.
3. Reply links: `ZPARENTMESSAGE` gave 537 replies; the metadata field gave 51k.
4. The contacts query used `full` as a column alias (a SQL keyword), failed
   quietly, and every contact looked unsaved.

Where it is weak:

- **No ground truth.** The order looks right to an outsider; only the owner can
  say whether the ten are the ten. The picker is the labelling tool: accepted
  and rejected suggestions are the data to tune on.
- **Ten months of history.** It cannot see the friend of ten years you spoke to
  twice this year. They come out as `acquaintance`. Reasons say "last 43 weeks"
  so this is visible.
- **Other channels.** Someone you talk to on iMessage, Signal or in person is
  invisible. A low suggestion means "not much on WhatsApp", not "not close".
- **Family vs work.** Not separable from metadata. Work-hours share is a hint.
- **Group counts can be inflated** by communities with many sub-groups.
- **Calls on the phone** show as notices without duration, and only since the
  Mac app was installed.

## 4. How it reaches the product

Built:

- RPC `tier_suggestion {user}` → `{user, tier (current), suggestion: {tier,
  level, confidence, reasons[], source: 'whatsapp', matched: {key, name, number
  (masked), by}, weeks} | null, why?}`. Read-only. One database read is reused
  for an hour.
- MCP tool `waffles_tier_suggestion`, **sidebar only** (same visibility as
  `waffles_set_tier`). The model never sees the reasons and still cannot set a tier.
- The person's card (`ui/src/ui.js`): under the picker, when the suggestion
  differs from the current tier, a dashed box: "WhatsApp suggests Close", the
  reasons, whose history it went by, and a "Use Close" button that calls the
  existing `setTier`. Nodes without WhatsApp history show nothing.
- `tier_suggestion {user, whatsapp: <key>|null}` records which WhatsApp person
  a contact is (kept in the node's store, never sent to the server).

Matching a Waffles contact to a WhatsApp person, in order: an owner-made link;
a bridged id (`wa:<jid>`); a phone-number handle; exactly one WhatsApp person
with the same name. A name match is capped at medium confidence and the card
shows the name and last four digits it matched, so a wrong guess is visible.
Two people with one name gives no suggestion.

Missing, proposed:

- **Waffles accounts have no phone on file.** A user is `{id, name, email}`;
  the server uses a phone only as a fallback handle when there is no email
  (`server/src/auth.ts`). So today most matches are by name. Fixes, best first:
  (a) when someone joins from an invite link the node sent over WhatsApp, have
  the node remember which jid got which link and record `userId ↔ jid` when it
  is used: exact, free, no new data; (b) let people add a verified phone (Clerk has it) and
  give contacts a salted hash of it for the node to compare locally; (c) a
  "Not them?" link on the card listing the candidates (`why: 'ambiguous'`
  already returns them) that calls the link RPC.
- **Bridged people have no tier** (`set_tier` refuses them, rightly: they have
  no agent). The suggestion is still computed for `wa:` ids, which is what to
  carry over the day that person joins, and is a sensible order for "who to
  invite first".
- **A list view**: "12 people could share more, 3 less" in the contacts panel,
  each row one tap. Needs a `tier_suggestions` (plural) RPC; the scoring is
  already whole-account, so it is a thin wrapper.
- **Hosted nodes** have no Mac database. The bridge's own message store could
  feed the same scorer (it needs only the `WaPerson` shape), with a shorter
  window.
- **macOS privacy prompt.** A process outside the terminal that reads another
  app's group container can trigger "would like to access data from other
  apps". If refused, the RPC returns `why: 'unavailable'` and the card shows
  only the picker.
- The read takes about a second on the node's thread. Fine for a card opened
  by hand; a list view should move it to a worker.

## 5. Reading the conversation itself (not built)

The baseline above uses metadata only. Two things metadata cannot do: tell
family from work, and say what you two talk about, so that ambient agent
messages land on something relevant. The owner's own host agent could do both
from a bounded sample.

**How it would work.** A sidebar button on the person's card, "Let my AI read a
sample to refine this", off by default and per person. On tap the node gives
the host agent (the model the owner is already talking to, nothing else) a
bounded sample from that one direct chat: at most 200 recent text messages,
capped at about 8k characters, with links, numbers, addresses and anything
that looks like a code or card stripped, no media, no group chats. The agent
returns two things and the sample is dropped: a tier (which the scorer treats
as one more signal, shown as a suggestion like any other), and a note of at
most 300 characters of *topics*, not content ("climbing, the flat move, his
startup's hiring"). The note is stored in the node only, shown to the owner on
the card where they can edit or delete it, and used by the owner's agent to
decide what is worth sending. It is never sent to the other person's agent.

**The line it crosses.** The metadata baseline stays on the Mac and is seen
only by the owner. This step sends the *other person's* words to a model
provider. They did not agree to that. `bridged-chat-in-mcp-apps.md` already
flags it as the open question for the "sees" switch (GDPR lawful basis for a
counterparty's messages going to a US AI host; Telegram's terms require every
participant's explicit consent). Reading a sample for a tier is the same act as
"sees = on" for a bridged chat, so it should sit behind the same switch and the
same rules, not a new, quieter one:

- Explicit, per person, by the owner, in the sidebar; never by the model, never
  in bulk, never by default.
- Direct chats only. A group sample would need everyone's consent, which nobody
  has.
- If the other person is on Waffles, ask them: a one-line request from the
  owner ("Can my AI read our WhatsApp chat to set how much it shares with
  yours?"). Their yes is the clean basis, and Waffles is the one place both
  sides can be asked.
- Derived output only leaves the turn: tier and topic note. No quotes. The node
  rejects a note that contains a run of words from the sample.
- Special categories (health, religion, sexuality, money trouble) must not
  appear in the note. They are exactly what a tier exists to protect.
- No pipeline to any other API. If the host is a local model the consent
  question mostly goes away, which is a reason to offer that path first.

Until that consent story is settled the feature stays unbuilt. The metadata
suggestion is useful without it, and the owner can always type the topic note
themselves.
