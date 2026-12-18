// Which email is a conversation with a person, and which is mail sent at
// people (newsletters, notifications, receipts, alerts)?
//
// Only conversations come into Waffles. The rest stays in the mail app (and
// the person's AI can still reach it through its own mail connector).
//
// A thread is a conversation when any of these hold, strongest first:
//   1. the owner wrote in it (a reply, or they started it)
//   2. someone wrote in it from a personal address, without bulk marks:
//      no List-Unsubscribe / List-Id / Precedence: bulk / Auto-Submitted
//      (or Apple Mail's own flags for those), and not a no-reply or role
//      address (noreply@, notifications@, billing@, …)
// So a newsletter you answered once is a conversation from then on, and a
// cold email from a real person is one even before you reply.

export type MessageSignals = {
  fromMe: boolean
  sender: string // address, lower case
  // Marks Apple Mail keeps per message, or that the headers carry: any one
  // of them says "sent to a list, or by a machine".
  unsubscribe?: boolean
  list?: boolean
  automated?: boolean
  bulkHeader?: string | null
}

const NOREPLY = /^(no[-_.]?reply|do[-_.]?not[-_.]?reply|donotreply|mailer-daemon|postmaster|bounces?|notifications?|notify|alerts?|updates?|news(letter)?s?|digest|marketing|promo(tions)?|offers|deals|receipts?|billing|invoices?|orders?|shipping|account(s)?|security|verify|verification|calendar-notification|calendar|reminders?|automated|auto|system|daemon|info|support|help|hello|hi|team|contact|feedback|service|customerservice|customer[-_.]?service|care|admin|webmaster|jobs|careers|talent|events?|community|members?|membership|subscriptions?)([-_.+].*)?$/i
// Domains that only ever send machine mail. (Not company domains like
// google.com or stripe.com: their people write from there too. Their
// notifications carry List-Unsubscribe or a no-reply address anyway.)
const MACHINE_DOMAIN = /(^|\.)(mailchimp(app)?\.com|mcsv\.net|sendgrid\.net|amazonses\.com|mandrillapp\.com|sparkpostmail\.com|mailgun\.org|hubspotemail\.net|substack\.com|beehiiv\.com|convertkit\.com|intercom-mail\.com|zendesk\.com|freshdesk\.com|facebookmail\.com|docusign\.net|luma-mail\.com|accounts\.google\.com|calendar-server\.bounces\.google\.com)$/i

export function isMachineAddress(address: string): boolean {
  const a = address.toLowerCase().trim()
  const at = a.lastIndexOf('@')
  if (at < 0) return true
  const local = a.slice(0, at), domain = a.slice(at + 1)
  if (NOREPLY.test(local)) return true
  if (MACHINE_DOMAIN.test(domain)) return true
  // Bounce and tracking addresses: long random-looking local parts.
  if (/^(bounce|return|rp|reply)[-+._]/.test(local) || (local.length > 40 && /\d{6,}|[a-f0-9]{20,}/.test(local))) return true
  return false
}

export function isBulk(m: MessageSignals): boolean {
  return !!(m.unsubscribe || m.list || m.automated || m.bulkHeader)
}

export type ThreadKind = 'conversation' | 'bulk'
export function classifyThread(msgs: MessageSignals[]): { kind: ThreadKind; why: string } {
  if (!msgs.length) return { kind: 'bulk', why: 'empty' }
  if (msgs.some((m) => m.fromMe)) return { kind: 'conversation', why: 'you wrote in it' }
  const personal = msgs.find((m) => !isBulk(m) && !isMachineAddress(m.sender))
  if (personal) return { kind: 'conversation', why: 'a person wrote to you' }
  const m = msgs[msgs.length - 1]
  return { kind: 'bulk', why: m.bulkHeader || (m.unsubscribe ? 'list-unsubscribe' : m.list ? 'mailing list' : m.automated ? 'automated' : 'no-reply sender') }
}
