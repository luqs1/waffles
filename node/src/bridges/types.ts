// The seam for bridges (WhatsApp first; then Slack, ./slack.ts, and Teams,
// ./teams.ts and ./teams-local.ts; all read-only into their networks).
//
// A bridge carries one outside network's chats into the node. It turns that
// network's messages into ordinary Waffles messages on chats whose
// `transport` is the network's name, and sends our replies back out. The
// WhatsApp bridge (./whatsapp.ts) is a whatsmeow (Go) sidecar the node
// starts and talks to over stdio; on a Mac with WhatsApp installed, the local
// bridge (./whatsapp-local.ts) reads the WhatsApp app's own database and
// sends through the app instead. Email (./email.ts) reads mail apps' stores
// the same way (Apple Mail first): every account, threads as chats, read-only.
// This file is the contract they all meet.

export type Network = 'whatsapp' | 'slack' | 'teams' | 'email'

// One of the owner's own mail accounts, as an email bridge sees it.
export type MailAccount = { id: string; address: string | null; addresses: string[]; kind: 'gmail' | 'exchange' | 'imap' | 'local'; on: boolean; messages?: number }

export type BridgeStatus = {
  network: Network
  // 'unlinked' until the person scans the QR code, 'linking' while the
  // sidecar waits for the scan, 'linked' once messages flow.
  status: 'unlinked' | 'linking' | 'linked'
  // How this bridge connects. 'local' uses the WhatsApp app already on this
  // Mac: nothing to scan, and no linked device. Absent means a linked device.
  // 'app' (Slack): a Slack app the person created in their own workspace.
  // 'graph' (Teams): Microsoft Graph with the person's own sign-in.
  mode?: 'local' | 'device' | 'app' | 'graph'
  account?: string | null // e.g. the WhatsApp phone number, once linked
  accountName?: string | null // the name on that account, if known
  connected?: boolean // linked and online right now
  readOnly?: boolean // chats can be read here but not answered (reply in the app itself)
  warning?: string // what linking risks, shown before the person links
  error?: { code: string; message: string } | null // the last thing that went wrong, if any
  reason?: string // why it became unlinked (e.g. 'logged_out' when the phone removed it)
  // A history import under way: how many messages are in, of how many. Null when none is running.
  importing?: { done: number; total: number } | null
  // Linked, but nothing new can arrive right now, and why (e.g. the WhatsApp
  // app isn't open on this Mac). Null when messages are flowing.
  stalled?: { code: string; message: string } | null
  lastChangeAt?: number | null // when the network last gave us anything (ms)
  waiting?: string | null // linked, but holding back, and why (e.g. 'not signed in yet')
  imported?: { at: number; messages: number; chats: number } | null // the last history import that finished
  problem?: string | null // error.code again, flat (e.g. 'wa_db_unreadable'); null when all is well
  import?: { done: number; total: number } | null // the same as `importing`
  available?: boolean // a 'local' bridge: the app's data is on this Mac, so it can be switched on
  // Slack: each workspace read here, and how (live over Socket Mode, or polled).
  workspaces?: { team: string; name: string; url?: string | null; user?: string | null; realtime: boolean; live: boolean; conversations: number; error?: { code: string; message: string } | null }[]
  accounts?: MailAccount[] // email: the owner's accounts, and which are switched on
  // Only who wrote, when and where: the words can't be read here (WhatsApp on
  // Windows encrypts them). Each message's text says what kind it is ("[Photo]").
  activityOnly?: boolean
  note?: string | null // a standing line about this bridge, for the status and the UI
}

// A person on the other network, as the node keeps them:
// {id:'wa:<jid>', name, handle: phone, bridge: network}.
export type BridgedPerson = { id: string; name: string; handle?: string }

// What a bridge hands the node when something arrives from outside.
export type BridgedMessage = {
  network: Network
  // `account`: which of the owner's own addresses this chat is on (email, where a person has several).
  chat: { id: string; kind: 'dm' | 'group'; title: string; members: BridgedPerson[]; account?: string }
  id: string
  from: string // a bridged person's id; '' when fromMe
  fromMe?: boolean // the owner wrote it (on their phone, or through us)
  sender?: BridgedPerson // who wrote it, for groups where they may be new
  ts: number
  text?: string
  replyTo?: string
  history?: boolean // part of the first import, not a new arrival
  attachment?: { type: 'link' | 'file' | 'event'; title: string; subtitle?: string; url?: string }
}

// What the network itself says about a chat: its own unread count (so a chat
// read on the phone is read here too), and whether it is archived there.
export type BridgedChatState = { id: string; unread: number; archived?: boolean }

// A bridge that follows a store (the local WhatsApp bridge) hands things over
// in batches. The node answers whether it took the batch: `false` means "not
// now" (not signed in, say), and the bridge keeps its place and offers the
// same things again later. Nothing is ever skipped because nobody was ready.
export type BridgeBatch = {
  network: Network
  messages: BridgedMessage[] // new arrivals, or history when `history` is set
  history?: boolean
  // The network keeps its own unread counts and sends them in `chats`: the
  // node takes those as they are, and doesn't count arrivals itself.
  ownsUnread?: boolean
  updates?: BridgedMessage[] // messages handed over before whose words changed since (an edit, a caption that came later), or that had no words then
  removed?: string[] // message ids that were deleted
  chats?: BridgedChatState[]
}

export interface Bridge {
  readonly network: Network
  status(): Promise<BridgeStatus>
  // The last known status, without asking the sidecar (for `state`).
  current?(): BridgeStatus
  // Start linking. Returns the raw QR payload the sidebar draws, or
  // {status:'linked'} if it already is. With `phone`, pairs by phone number
  // instead: returns the 8-character `pairCode` the person types into
  // WhatsApp on that phone (no second screen needed). A 'local' bridge has
  // nothing to scan: it checks access and answers {status:'linked'}, or
  // throws an error that says what to switch on.
  //
  // Slack: with `token` (the person's own app's user token, xoxp-…) and
  // optionally `appToken` (xapp-…, for real time), checks them with Slack and
  // starts reading that workspace. Without a token it answers
  // {status:'needs_token', manifestUrl, steps}: what to create in Slack first.
  //
  // A bridge that signs in on the web (Teams) answers with the `url` to open,
  // or with `device`, a `code` to type at that url; it links itself once the
  // person is done there.
  //
  // Email: `accounts` picks which of the owner's mail accounts to read (all by default).
  link(opts?: { phone?: string; token?: string; appToken?: string; team?: string; device?: boolean; channels?: boolean; accounts?: string[] }): Promise<{ qr?: string; pairCode?: string; phone?: string; url?: string; code?: string; expiresAt?: number; status?: string; account?: string | null; accountName?: string | null; warning?: string; manifestUrl?: string; steps?: string[]; team?: string; realtime?: boolean }>
  // `team` (Slack): only that workspace.
  unlink(opts?: { team?: string }): Promise<void>
  // Send the owner's message into a bridged chat.
  send(chatId: string, text: string, opts?: { replyTo?: string }): Promise<{ id: string; ts: number }>
  // Called for every inbound message; returns an unsubscribe function.
  onMessage(fn: (m: BridgedMessage) => void): () => void
  // Batches instead of single messages (see BridgeBatch). A node that listens
  // here does not also listen with onMessage.
  onBatch?(fn: (b: BridgeBatch) => boolean | void): () => void
  // Called whenever the status (or account) changes.
  onStatus?(fn: (s: BridgeStatus) => void): () => void
  // Read history again, on purpose. Bounds default to the first import's.
  reimport?(opts?: { days?: number | null; perChat?: number | null; chats?: number | null }): Promise<{ total: number }>
  // Begin work if there is a session already; stop everything.
  start?(): void
  stop?(): Promise<void>
}
