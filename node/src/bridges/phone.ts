// Phone numbers for "Link with phone number" (WhatsApp's pairing code).
//
// WhatsApp wants the account's number in international form: country code
// first, digits only. People type "+44 7700 900000", "0044 7700-900000" or
// "07700 900000"; the first two are fine, the third is missing its country
// code and we say so rather than guess. The Go sidecar checks again.

export type PhoneCheck = { ok: true; digits: string; display: string } | { ok: false; message: string }

export function normalisePhone(raw: unknown): PhoneCheck {
  let t = String(raw ?? '').trim()
  if (t.startsWith('00')) t = t.slice(2)
  const digits = t.replace(/\D/g, '')
  if (digits.length < 7 || digits.length > 15) return { ok: false, message: "That doesn't look like a full phone number." }
  if (digits.startsWith('0')) return { ok: false, message: 'Start with your country code, like +44.' }
  return { ok: true, digits, display: `+${digits}` }
}

// "ABCD1234" or "ABCD-1234" → "ABCD-1234", the way WhatsApp shows it.
export function formatPairCode(code: string) {
  const c = String(code || '').replace(/[^0-9A-Za-z]/g, '').toUpperCase()
  return c.length === 8 ? `${c.slice(0, 4)}-${c.slice(4)}` : c
}
