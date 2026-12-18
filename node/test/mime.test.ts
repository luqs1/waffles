// Email into words: headers, charsets, HTML, quoted replies and signatures,
// attachments as names, and the marks of bulk mail. Pure functions, no files.

import { describe, expect, test } from 'bun:test'
import { classifyThread, isMachineAddress } from '../src/bridges/mail/classify'
import { decodeWords, htmlToText, parseAddresses, parseMail, params, trimReply } from '../src/bridges/mail/mime'

const mail = (head: string[], body: string) => new TextEncoder().encode(`${head.join('\r\n')}\r\n\r\n${body}`)

describe('headers', () => {
  test('encoded words, adjacent ones joined, raw UTF-8 kept', () => {
    expect(decodeWords('=?UTF-8?B?Wm/DqyBNYXJ0w61u?=')).toBe('Zoë Martín')
    expect(decodeWords('=?iso-8859-1?Q?Caf=E9_au_lait?= =?UTF-8?Q?_=E2=82=AC5?=')).toBe('Café au lait €5')
    expect(decodeWords(Buffer.from('Grüße', 'utf8').toString('latin1'))).toBe('Grüße')
  })
  test('addresses: names, quotes, commas inside quotes, no angle brackets', () => {
    expect(parseAddresses('"Diaz, Ana" <Ana@Example.com>, bob@example.com, =?UTF-8?Q?Zo=C3=AB?= <zoe@x.io>')).toEqual([
      { address: 'ana@example.com', name: 'Diaz, Ana' },
      { address: 'bob@example.com', name: '' },
      { address: 'zoe@x.io', name: 'Zoë' },
    ])
    expect(parseAddresses('undisclosed-recipients:;')).toEqual([])
  })
  test('content-type params, RFC 2231 file names', () => {
    expect(params('text/HTML; charset="utf-8"')).toEqual({ value: 'text/html', p: { charset: 'utf-8' } })
    expect(params("attachment; filename*=UTF-8''r%C3%A9sum%C3%A9.pdf").p.filename).toBe('résumé.pdf')
    expect(params('attachment; filename*0="long"; filename*1="name.txt"').p.filename).toBe('longname.txt')
  })
})

describe('bodies', () => {
  test('plain text, quoted-printable, Latin-1', () => {
    const m = parseMail(mail(['From: Ana <ana@x.com>', 'Subject: hi', 'Content-Type: text/plain; charset=iso-8859-1', 'Content-Transfer-Encoding: quoted-printable', 'Message-ID: <a1@x.com>'], 'Caf=E9 at 3? Long line that wraps=\r\n here.'))
    expect(m.text).toBe('Café at 3? Long line that wraps here.')
    expect(m.messageId).toBe('a1@x.com')
    expect(m.from).toEqual({ address: 'ana@x.com', name: 'Ana' })
  })
  test('multipart/alternative prefers the plain part; HTML-only is made into text', () => {
    const alt = mail(['From: a@x.com', 'Content-Type: multipart/alternative; boundary="b1"'], '--b1\r\nContent-Type: text/plain\r\n\r\nplain words\r\n--b1\r\nContent-Type: text/html\r\n\r\n<p>html words</p>\r\n--b1--')
    expect(parseMail(alt).text).toBe('plain words')
    const html = mail(['From: a@x.com', 'Content-Type: text/html; charset=utf-8', 'Content-Transfer-Encoding: base64'], Buffer.from('<html><head><style>p{}</style></head><body><p>Hi&nbsp;Sam,</p><p>See <a href="https://x.com">the doc</a> &amp; reply.</p><ul><li>one</li><li>two</li></ul></body></html>').toString('base64'))
    expect(parseMail(html).text).toBe('Hi Sam,\n\nSee the doc & reply.\n\n- one\n- two')
  })
  test('attachments are names only, from nested parts', () => {
    const m = parseMail(mail(['From: a@x.com', 'Content-Type: multipart/mixed; boundary="m"'], [
      '--m', 'Content-Type: multipart/alternative; boundary="a"', '', '--a', 'Content-Type: text/plain', '', 'see attached', '--a--',
      '--m', 'Content-Type: application/pdf; name="deck.pdf"', 'Content-Disposition: attachment; filename="deck.pdf"', 'Content-Transfer-Encoding: base64', '', 'JVBERi0=',
      '--m', 'Content-Type: image/png', 'Content-Disposition: inline; filename="logo.png"', '', 'xx',
      '--m--',
    ].join('\r\n')))
    expect(m.text).toBe('see attached')
    expect(m.attachments).toEqual(['deck.pdf', 'logo.png'])
  })
  test('a long message is cut, and says so', () => {
    const m = parseMail(mail(['From: a@x.com'], 'x'.repeat(500)), { maxChars: 100 })
    expect(m.text.startsWith('x'.repeat(100))).toBe(true)
    expect(m.text).toContain('[cut: 500 characters in all]')
  })
  test('an .emlx: the length line and the plist are not words', () => {
    const body = 'From: a@x.com\r\nSubject: s\r\n\r\nhello there\r\n'
    const emlx = new TextEncoder().encode(`${Buffer.byteLength(body)}  \n${body}<?xml version="1.0"?><plist><dict/></plist>`)
    expect(parseMail(emlx).text).toBe('hello there')
  })
})

describe('what this message adds', () => {
  test('Gmail-style "On … wrote:" and the quote below go', () => {
    expect(trimReply('Sounds good, Thursday.\n\nOn Tue, 3 Dec 2026 at 10:00, Ana Diaz <ana@x.com>\nwrote:\n> Shall we meet?\n> A')).toBe('Sounds good, Thursday.')
    expect(trimReply('Yes!\nOn Mon, Dec 1, 2026 at 9:12 AM Bob <b@x.com> wrote:\n> old')).toBe('Yes!')
  })
  test('Outlook "From: … Sent: …" with its rule, and Original Message', () => {
    expect(trimReply('Agreed.\n\n________________________________\nFrom: Ana Diaz <ana@x.com>\nSent: Tuesday, December 3, 2026 10:00\nTo: Me\nSubject: plan\n\nold words')).toBe('Agreed.')
    expect(trimReply('ok\n-----Original Message-----\nFrom: x')).toBe('ok')
  })
  test('signatures: "-- " and "Sent from my iPhone"', () => {
    expect(trimReply('See you then.\n\n-- \nAna Diaz\nCEO, Example')).toBe('See you then.')
    expect(trimReply('On my way\n\nSent from my iPhone')).toBe('On my way')
  })
  test('interleaved "> " quotes go when there are own words; a bare quote is kept rather than nothing', () => {
    expect(trimReply('> can you do Friday?\nYes, Friday works.\n> and the deck?\nAttached.')).toBe('Yes, Friday works.\nAttached.')
    expect(trimReply('> only a quote')).toBe('> only a quote')
  })
  test('HTML replies: the quoted part is cut at the mail app\'s mark', () => {
    expect(htmlToText('<div>Thanks!</div><div class="gmail_quote"><div>On Tue … wrote:</div><blockquote>old</blockquote></div>')).toBe('Thanks!')
    expect(htmlToText('<p>Done.</p><blockquote type="cite">old</blockquote>')).toBe('Done.')
    expect(htmlToText('<p>Noted</p><div id="divRplyFwdMsg"><b>From:</b> Ana</div><div>old</div>')).toBe('Noted')
    // Nothing written above the quote (a bare forward): keep it all.
    expect(htmlToText('<blockquote type="cite">the forwarded words</blockquote>')).toBe('the forwarded words')
  })
})

describe('bulk or person', () => {
  test('headers mark bulk mail', () => {
    expect(parseMail(mail(['From: news@x.com', 'List-Unsubscribe: <mailto:u@x.com>'], 'hi')).bulk).toBe('list-unsubscribe')
    expect(parseMail(mail(['From: a@x.com', 'Precedence: bulk'], 'hi')).bulk).toBe('precedence:bulk')
    expect(parseMail(mail(['From: a@x.com', 'Auto-Submitted: auto-replied'], 'hi')).bulk).toBe('auto-submitted:auto-replied')
    expect(parseMail(mail(['From: a@x.com', 'Auto-Submitted: no'], 'hi')).bulk).toBeNull()
  })
  test('no-reply and role addresses are machines; people are not', () => {
    for (const a of ['noreply@x.com', 'no-reply@github.com', 'notifications@github.com', 'receipts+abc@stripe.com', 'billing@x.io', 'news@substack.com', 'someone@mailchimpapp.com']) expect(isMachineAddress(a)).toBe(true)
    for (const a of ['ana.diaz@x.com', 'sam@google.com', 'j@stripe.com', 'luqmaan@example.dev']) expect(isMachineAddress(a)).toBe(false)
  })
  test('a thread is a conversation if the owner wrote in it, or a person wrote to them', () => {
    expect(classifyThread([{ fromMe: false, sender: 'news@x.com', unsubscribe: true }]).kind).toBe('bulk')
    expect(classifyThread([{ fromMe: false, sender: 'news@x.com', unsubscribe: true }, { fromMe: true, sender: 'me@x.com' }]).kind).toBe('conversation')
    expect(classifyThread([{ fromMe: false, sender: 'ana@x.com' }]).kind).toBe('conversation')
    expect(classifyThread([{ fromMe: false, sender: 'ana@x.com', list: true }]).kind).toBe('bulk')
    expect(classifyThread([{ fromMe: false, sender: 'noreply@bank.com' }]).kind).toBe('bulk')
  })
})
