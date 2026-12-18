// Email as evidence for tiers (node/src/relationships/email.ts), from a
// pretend Mail index (test/fake-mail.ts). Never 'close' from email alone.

import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createRelationships } from '../src/relationships'
import { readEmail, suggestFromEmail } from '../src/relationships/email'
import { fakeMail, type FakeMail } from './fake-mail'

const NOW = Date.parse('2026-12-15T12:00:00Z')
const DAY = 86400_000
const GMAIL = 'AAAA1111-0000-4000-8000-000000000001'
const WORK = 'BBBB2222-0000-4000-8000-000000000002'
const ME = { address: 'me@gmail.com', name: 'Me' }
const ME_WORK = { address: 'me@work.example', name: 'Me' }

let home: string
let mail: FakeMail

beforeAll(() => {
  home = mkdtempSync(join(tmpdir(), 'yap-rel-mail-'))
  mail = fakeMail(join(home, 'V10'))
  mail.account(GMAIL, 'gmail')
  mail.account(WORK, 'ews')
  const sam = { address: 'sam@work.example', name: 'Sam Lee' }
  const ana = { address: 'ana@friends.example', name: 'Ana Diaz' }
  const old = { address: 'old@client.example', name: 'Old Client' }
  for (let w = 1; w <= 6; w++) {
    mail.message({ account: WORK, mailbox: 'Inbox', from: sam, to: [ME_WORK], subject: `w${w}`, text: 'x', date: NOW - w * 7 * DAY, conv: `sam${w}`, read: true })
    mail.message({ account: WORK, mailbox: 'Sent Items', from: ME_WORK, to: [sam], subject: `Re: w${w}`, text: 'y', date: NOW - w * 7 * DAY + 3600_000, conv: `sam${w}`, read: true })
  }
  for (let w = 1; w <= 5; w++) {
    mail.message({ account: GMAIL, from: ana, to: [ME], subject: `a${w}`, text: 'x', date: NOW - w * 7 * DAY, conv: `ana${w}`, read: true })
    mail.message({ account: GMAIL, mailbox: '[Gmail]/Sent Mail', from: ME, to: [ana], subject: `Re: a${w}`, text: 'y', date: NOW - w * 7 * DAY + 3600_000, conv: `ana${w}`, read: true })
  }
  for (let w = 0; w < 6; w++) {
    mail.message({ account: WORK, mailbox: 'Inbox', from: old, to: [ME_WORK], subject: `o${w}`, text: 'x', date: NOW - (320 + w * 7) * DAY, conv: `old${w}`, read: true })
    mail.message({ account: WORK, mailbox: 'Sent Items', from: ME_WORK, to: [old], subject: `Re: o${w}`, text: 'y', date: NOW - (320 + w * 7) * DAY + 3600_000, conv: `old${w}`, read: true })
  }
  for (let i = 0; i < 3; i++) mail.message({ account: WORK, mailbox: 'Inbox', from: { address: 'jo@agency.example', name: 'Jo' }, to: [ME_WORK], subject: `role ${i}`, text: 'hi', date: NOW - (10 + i) * DAY, conv: `jo${i}` })
  mail.message({ account: GMAIL, from: { address: 'writer@substack.com', name: 'News' }, to: [ME], subject: 'issue', text: 'n', unsub: true, date: NOW - 2 * DAY, conv: 'n' })
})
afterAll(() => { mail.close(); rmSync(home, { recursive: true, force: true }) })

describe('email signals', () => {
  test('who the owner is, and what each person looks like', () => {
    const snap = readEmail({ dir: mail.dir, now: NOW })
    expect(snap.own.sort()).toEqual(['me@gmail.com', 'me@work.example'])
    expect(snap.people.get('sam@work.example')).toMatchObject({ sent: 6, received: 6, twoWayWeeks: 6, colleague: true })
    expect(snap.people.get('ana@friends.example')).toMatchObject({ sent: 5, received: 5, colleague: false })
    expect(snap.people.get('jo@agency.example')).toMatchObject({ sent: 0, received: 3 })
    expect(snap.people.has('writer@substack.com')).toBe(false)
  })

  test('suggestions: team for real two-way mail, acquaintance otherwise, never close', () => {
    const snap = readEmail({ dir: mail.dir, now: NOW })
    const s = (a: string) => suggestFromEmail(snap.people.get(a)!, snap)!
    expect(s('sam@work.example')).toMatchObject({ tier: 'team' })
    expect(s('sam@work.example').reasons.join(' ')).toContain('Same work domain')
    expect(s('ana@friends.example').tier).toBe('team')
    expect(s('jo@agency.example')).toMatchObject({ tier: 'acquaintance', reasons: ['3 emails from them, none from you'] })
    expect(s('old@client.example').tier).toBe('acquaintance') // faded
    for (const p of snap.people.values()) expect(suggestFromEmail(p, snap)?.tier).not.toBe('close')
  })

  test('a Waffles contact is found by their email; email stands when WhatsApp has nothing', () => {
    const rel = createRelationships({ whatsappDir: false, mailDir: mail.dir, now: () => NOW })
    const r = rel.forContact({ id: 'u_sam', name: 'Sam', email: 'Sam@Work.example' })
    expect(r.suggestion).toMatchObject({ tier: 'team', source: 'email', matched: { key: 'sam@work.example', by: 'email' } })
    expect(r.email?.address).toBe('sam@work.example')
    // A person who came in over the email bridge.
    expect(rel.forContact({ id: 'em:jo@agency.example', name: 'Jo', bridge: 'email' }).suggestion?.tier).toBe('acquaintance')
    // Email off: as before.
    const off = createRelationships({ whatsappDir: false, mailDir: () => false })
    expect(off.forContact({ id: 'u_sam', email: 'sam@work.example' })).toMatchObject({ suggestion: null, why: 'unavailable' })
  })
})
