// A pretend WhatsApp for Windows: the IndexedDB folder WebView2 keeps
// (model-storage: message, chat, contact, group-metadata) and the Local
// Storage entry with the owner's number, written in Chromium's formats by
// fixtures/idb-writer.ts. Message text is never there in the clear (as in the
// real app): each message has only `msgRowOpaqueData`.

import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { idbPut, writeIndexedDb, writeLog, type IdbRec } from './fixtures/idb-writer'

export const ME = '447700900000'
export const MUM = '447700900111@c.us'
export const SAM_LID = '98765432101234@lid'
export const SAM_PHONE = '447700900222'
export const FAMILY = '120363000000000001@g.us'
export const NEWS = '120363999999999999@newsletter'
export const SECRET = 'words WhatsApp keeps encrypted'

const STORES = ['message', 'chat', 'contact', 'group-metadata']
const day = 86400
// A message record as WhatsApp Web stores it (no words in the clear).
export function msg(o: { fromMe?: boolean; chat: string; stanza: string; participant?: string; type?: string; t: number; quoted?: string }) {
  const id = `${o.fromMe ? 'true' : 'false'}_${o.chat}_${o.stanza}${o.participant ? `_${o.participant}` : ''}`
  const [user, server] = o.chat.split('@')
  return {
    id, rowId: 1, type: o.type || 'chat', t: o.t, from: o.fromMe ? `${ME}@c.us` : o.chat,
    to: { _serialized: o.chat, server, user }, ...(o.participant ? { author: { _serialized: o.participant, server: 'lid', user: o.participant.split('@')[0] } } : {}),
    ack: 2, viewMode: 'VISIBLE', ...(o.quoted ? { quotedStanzaID: o.quoted } : {}),
    msgRowOpaqueData: { _keyId: 1, _scheme: 1, iv: [1, 2, 3] },
  }
}

export type FakeWaWindows = { dir: string; now: number; put: (store: string, key: string, value: unknown, opts?: { deleted?: boolean }) => void }

export function fakeWhatsAppWindows(root: string, now = Math.floor(Date.now() / 1000)): FakeWaWindows {
  const dir = join(root, 'IndexedDB')
  const level = join(dir, 'https_web.whatsapp.com_0.indexeddb.leveldb')
  const m = (o: Parameters<typeof msg>[0]): IdbRec => ({ key: msg(o).id, value: msg(o) })
  writeIndexedDb(level, [
    { id: 1, name: 'wawc', stores: [{ name: 'user', records: [] }] },
    {
      id: 2, name: 'model-storage', stores: [
        { name: 'message', records: [
          m({ chat: MUM, stanza: 'MUM1', t: now - 3 * day }),
          m({ chat: MUM, stanza: 'MUM2', fromMe: true, t: now - 3 * day + 60, quoted: 'MUM1' }),
          m({ chat: MUM, stanza: 'MUM3', type: 'image', t: now - 2 * day }),
          m({ chat: SAM_LID, stanza: 'SAM1', type: 'ptt', t: now - day }),
          m({ chat: FAMILY, stanza: 'FAM1', participant: SAM_LID, t: now - 3600 }),
          m({ chat: FAMILY, stanza: 'FAM2', type: 'gp2', participant: SAM_LID, t: now - 3500 }), // "Sam joined": left out
          m({ chat: NEWS, stanza: 'NEWS1', t: now - 100 }), // a channel: left out
          m({ chat: MUM, stanza: 'OLD1', t: now - 400 * day }), // older than a year: in by default, out with --days 365
        ] },
        { name: 'chat', records: [
          { key: MUM, value: { id: MUM, t: now - 2 * day, unreadCount: 1, archive: false } },
          { key: SAM_LID, value: { id: SAM_LID, t: now - day, unreadCount: 0, archive: true } },
          { key: FAMILY, value: { id: FAMILY, t: now - 3600, unreadCount: -1, name: 'Family' } },
          { key: NEWS, value: { id: NEWS, t: now - 100, unreadCount: 3 } },
        ] },
        { name: 'contact', records: [
          { key: MUM, value: { id: MUM, name: 'Mum', shortName: 'Mum', pushname: 'Margaret', isAddressBookContact: 1 } },
          { key: SAM_LID, value: { id: SAM_LID, pushname: 'Sam', phoneNumber: `${SAM_PHONE}@c.us` } },
        ] },
        { name: 'group-metadata', records: [{ key: FAMILY, value: { id: FAMILY, subject: 'Family', creation: now - 900 * day } }] },
      ],
    },
  ], { origin: 'https_web.whatsapp.com_0@1' })
  // Local Storage: "_<origin>\0\x01last-wid-md" → "\x01<number>:<device>@c.us".
  const ls = join(root, 'Local Storage', 'leveldb')
  mkdirSync(ls, { recursive: true })
  const enc = (s: string) => Uint8Array.from([...s].map((c) => c.charCodeAt(0)))
  writeLog(join(ls, '000003.log'), [[{ key: enc('_https://web.whatsapp.com\0\x01last-wid-md'), value: enc(`\x01${ME}:7@c.us`), seq: 1 }]])
  let seq = 1000
  return {
    dir, now,
    put: (store, key, value, opts) => idbPut(level, 2, STORES.indexOf(store) + 1, key, value, seq++, opts),
  }
}
