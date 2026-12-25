// A Telegram Desktop result.json, selected by the owner. See
// https://core.telegram.org/import-export. Only message text is opened.
import { readFile, stat } from 'node:fs/promises'
import { isAbsolute } from 'node:path'
import type { Kv } from './choice'
import type { Bridge, BridgeBatch, BridgeStatus, BridgedMessage } from './types'

export const TELEGRAM_PREFIX = 'tg:'
const IMPORTED = 'telegram:imported'
const peers = new Map([
  ['personal_chat', 'user'], ['bot_chat', 'user'], ['saved_messages', 'saved'], ['replies', 'replies'],
  ['private_group', 'chat'],
  ['private_supergroup', 'channel'], ['public_supergroup', 'channel'],
  ['private_channel', 'channel'], ['public_channel', 'channel'],
])

type JsonObject = Record<string, unknown>
type ExportChat = { id: number; name?: unknown; type: string; messages: unknown[] }
const obj = (v: unknown): JsonObject | undefined => v && typeof v === 'object' && !Array.isArray(v) ? v as JsonObject : undefined
const id = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v)
const str = (v: unknown) => typeof v === 'string' ? v : ''

function isChat(v: unknown): v is ExportChat {
  const c = obj(v)
  return !!c && id(c.id) && c.id >= 0 && peers.has(str(c.type)) && Array.isArray(c.messages)
}

function timestamp(m: JsonObject) {
  const seconds = str(m.date_unixtime) || (typeof m.date_unixtime === 'number' ? String(m.date_unixtime) : '')
  if (/^\d+$/.test(seconds)) {
    const ms = Number(seconds) * 1000
    if (ms > 0 && ms <= 8.64e15) return ms
  }
  const date = str(m.date)
  // An export's unqualified date is the exporting computer's wall time.
  return /^\d{4}-\d{2}-\d{2}T/.test(date) ? Date.parse(date) : NaN
}

function* messagesFrom(chat: ExportChat): Generator<BridgedMessage> {
  const peer = peers.get(chat.type)!
  const chatId = `${TELEGRAM_PREFIX}chat:${peer}:${chat.id}`
  const kind = peer === 'user' || peer === 'saved' ? 'dm' : 'group'
  const title = str(chat.name) || (peer === 'saved' ? 'Saved Messages' : 'Telegram chat')
  const members = peer === 'user' ? [{ id: `${TELEGRAM_PREFIX}person:user${chat.id}`, name: title }] : []
  const messageId = (value: number) => `${chatId}:message:${value}`
  for (const entry of chat.messages) {
    const m = obj(entry)
    if (!m || m.type !== 'message' || !id(m.id)) continue
    const parts = m.text ?? m.text_entities
    const text = Array.isArray(parts) ? parts.map((part) => typeof part === 'string' ? part : str(obj(part)?.text)).join('') : str(parts)
    const ts = timestamp(m)
    if (!text.trim() || !Number.isFinite(ts) || ts <= 0) continue
    const author = str(m.from_id)
    // Single-chat exports have no owner record. Keep Telegram's sender IDs
    // and names consistently across both export formats.
    const from = author ? `${TELEGRAM_PREFIX}person:${author}` : `${chatId}:author`
    yield {
      network: 'telegram', id: messageId(m.id), chat: { id: chatId, kind, title, members }, from, ts, text,
      sender: { id: from, name: str(m.from) || (peer === 'channel' ? title : 'Someone') },
      // Telegram sets reply_to_peer_id only when the reply points to another chat.
      ...(!m.reply_to_peer_id && id(m.reply_to_message_id) ? { replyTo: messageId(m.reply_to_message_id) } : {}),
    }
  }
}

async function readExport(path: string) {
  let data: string
  try {
    if (!(await stat(path)).isFile()) throw new Error()
    data = await readFile(path, 'utf8')
  } catch {
    throw new Error('Could not read the Telegram export. Choose a readable result.json file.')
  }
  let root: unknown
  try { root = JSON.parse(data.replace(/^\uFEFF/, '')) } catch {
    throw new Error('The Telegram export is not valid JSON. Export again in machine-readable JSON format.')
  }
  if (isChat(root)) return [root]
  const account = obj(root)
  const chatLists = [obj(account?.chats)?.list, obj(account?.left_chats)?.list].filter(Array.isArray)
  if (!chatLists.length) throw new Error('This file has no Telegram chat export. Select chats when exporting from Telegram Desktop.')
  const chats = chatLists.flat().filter(isChat)
  if (!chats.length && chatLists.some((list) => list.length)) throw new Error('This file contains no supported Telegram chats.')
  return chats
}

export function telegramExportBridge(kv?: Kv): Bridge {
  let imported = kv?.get(IMPORTED) === '1'
  let loading = false
  let stopped = false
  const batches = new Set<(b: BridgeBatch) => boolean | void>()
  const statuses = new Set<(s: BridgeStatus) => void>()
  const current = (): BridgeStatus => ({
    network: 'telegram', status: imported ? 'linked' : 'unlinked', mode: 'local', readOnly: true,
    note: 'Import a new Telegram Desktop export to add more messages.',
  })
  const update = (on: boolean) => {
    if (imported === on) return
    imported = on
    kv?.set(IMPORTED, on ? '1' : '0')
    for (const fn of statuses) fn(current())
  }
  return {
    network: 'telegram',
    current,
    status: async () => current(),
    onMessage: () => () => {},
    onBatch(fn) { batches.add(fn); return () => { batches.delete(fn) } },
    onStatus(fn) { statuses.add(fn); return () => { statuses.delete(fn) } },
    async stop() { stopped = true },
    async link(opts) {
      if (!opts?.exportPath || !isAbsolute(opts.exportPath)) throw new Error('Use waffles telegram import <result.json> to select an export.')
      if (loading) throw new Error('A Telegram import is already running.')
      loading = true
      try {
        const chats = await readExport(opts.exportPath)
        if (stopped || !batches.size) throw new Error('Start Waffles before importing Telegram history.')
        let messages: BridgedMessage[] = []
        const submit = () => {
          if (!messages.length) return
          const batch: BridgeBatch = { network: 'telegram', history: true, messages }
          for (const fn of batches) if (fn(batch) === false) throw new Error('Sign in to Waffles before importing Telegram history.')
          messages = []
        }
        for (const chat of chats) {
          for (const message of messagesFrom(chat)) {
            messages.push(message)
            if (messages.length === 1000) submit()
          }
        }
        submit()
        update(true)
        return { status: 'linked' }
      } finally { loading = false }
    },
    async unlink() {
      if (loading) throw new Error('Wait for the Telegram import to finish before removing it.')
      update(false)
    },
  }
}
