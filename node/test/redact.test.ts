// One redaction for every source (src/redact.ts): token shapes go, ordinary
// words that merely look a little like them stay.

import { describe, expect, test } from 'bun:test'
import { redactBatch, redactSecrets, SECRET_SHAPE } from '../src/redact'

// Built in pieces so no scanner takes these made-up values for real keys.
const k = (...parts: string[]) => parts.join('')

describe('redactSecrets', () => {
  test('hides every kind it knows', () => {
    const cases: [string, string][] = [
      [k('xo', 'xp-12345-67890-abcdef'), '[a Slack key, hidden]'],
      [k('xo', 'xc-LEAK-desktop-boot'), '[a Slack key, hidden]'],
      [k('xa', 'pp-1-A0B1C2'), '[a Slack key, hidden]'],
      [k('eyJhbGciOiJSUzI1NiJ9', '.eyJzdWIiOiIxMjM0In0', '.c2lnbmF0dXJl'), '[a key, hidden]'],
      [k('eyJhbGciOiJub25lIn0', '.eyJzdWIiOiIxMjM0In0', '.'), '[a key, hidden]'], // unsigned
      [k('0.A', 'XoA', 'b'.repeat(60)), '[a key, hidden]'],
      [k('ya', '29.a0AfH6SMB', 'c'.repeat(30)), '[a key, hidden]'],
      [k('1/', '/0gLd', 'd'.repeat(30)), '[a key, hidden]'],
      [k('AI', 'za', 'S'.repeat(35)), '[a key, hidden]'],
      [k('GOC', 'SPX-', 'e'.repeat(28)), '[a key, hidden]'],
      [k('gh', 'p_', 'f'.repeat(36)), '[a key, hidden]'],
      [k('github', '_pat_', '11AB', 'g'.repeat(40)), '[a key, hidden]'],
      [k('sk-', 'proj-', 'h1'.repeat(24)), '[a key, hidden]'],
      [k('sk-', 'ant-api03-', 'i2'.repeat(24)), '[a key, hidden]'],
      [k('sk', '_live_', 'j'.repeat(24)), '[a key, hidden]'],
      [k('AK', 'IA', 'ABCDEFGHIJKLMNOP'), '[a key, hidden]'],
    ]
    for (const [secret, label] of cases) {
      expect({ secret, out: redactSecrets(`before ${secret} after`) }).toEqual({ secret, out: `before ${label} after` })
      expect(SECRET_SHAPE.test(secret)).toBe(true)
    }
    expect(redactSecrets(k('Authorization: Bearer ', 'abcdefghijklmnopqrstuvwxyz0123'))).toBe('Authorization: Bearer [a key, hidden]')
  })

  test('leaves ordinary writing alone', () => {
    for (const s of [
      'xoxo-Mom', 'xoxo-love you', 'sk-learn is a Python library', 'sk-learn-and-pandas-and-numpy-and-scipy-together', 'Bearer of bad news, bearer bonds',
      'commit 3f9a2b7c1d0e9f8a7b6c5d4e3f2a1b0c9d8e7f6a', 'order 0.Ab12', 'the AKIA thing', 'ask_live_questions', 'eyJ is how base64 JSON starts',
      'https://example.com/file/d/1AbCdEfGhIjKlMnOpQrStUvWxYz0123456789/view', 'Tracking 1Z999AA10123456784', 'see 1//go there',
    ]) expect(redactSecrets(s)).toBe(s)
    expect(redactSecrets('')).toBe('')
    expect(redactSecrets(null)).toBeNull()
  })

  test('a batch: text, names, titles, link titles and urls; nothing else changes', () => {
    const t = k('gh', 'p_', 'f'.repeat(36))
    const b = redactBatch({ network: 'teams', history: true, messages: [{ network: 'teams', id: 'm1', from: 'p1', ts: 1, text: `key ${t}`, chat: { id: 'c1', kind: 'group', title: `Ops ${t}`, members: [{ id: 'p1', name: `Sam ${t}`, handle: 'sam@x.test' }] }, sender: { id: 'p1', name: `Sam ${t}` }, attachment: { type: 'link', title: `doc ${t}`, url: `https://x.test/?t=${t}` } }] })
    expect(JSON.stringify(b)).not.toContain(t)
    expect(b.messages[0]).toMatchObject({ id: 'm1', from: 'p1', ts: 1, text: 'key [a key, hidden]', chat: { id: 'c1', title: 'Ops [a key, hidden]', members: [{ id: 'p1', name: 'Sam [a key, hidden]', handle: 'sam@x.test' }] }, sender: { name: 'Sam [a key, hidden]' }, attachment: { title: 'doc [a key, hidden]', url: 'https://x.test/?t=[a key, hidden]' } })
    expect(b.history).toBe(true)
  })
})
