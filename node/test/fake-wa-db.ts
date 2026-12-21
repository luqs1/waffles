// A small WhatsApp Mac database for tests: the app's own table definitions
// (copied from a real install), filled with made-up people. Nothing here comes
// from anyone's real history.
//
//   Ana    close: every week for 30 weeks, heavy, calls, two small groups.
//          Half her chat is under her phone jid, half under her @lid.
//   Ben    team: eight weeks of weekday-morning messages, one call
//   Cara   one busy weekend 28 weeks ago, nothing since
//   Fay    a few messages, but eight calls over five weeks
//   Gus    five good weeks, then silence for six months
//   Dev    no direct chat; a group of five where we reply to each other
//   Moe    only a group of 20; Eve only a group of 80
//   Zed    only a group I have left
//   Shop   a business account that only writes to me
//   Hal    an unsaved number that wrote once
//   Sam ×2 two people with the same name (for matching)
//   plus six light contacts so the percentile cut-offs have something to stand on

import { Database } from 'bun:sqlite'
import { mkdirSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const CHAT_SCHEMA = `
CREATE TABLE ZWACHATSESSION ( Z_PK INTEGER PRIMARY KEY, Z_ENT INTEGER, Z_OPT INTEGER, ZARCHIVED INTEGER, ZCONTACTABID INTEGER, ZFLAGS INTEGER, ZHIDDEN INTEGER, ZIDENTITYVERIFICATIONEPOCH INTEGER, ZIDENTITYVERIFICATIONSTATE INTEGER, ZMESSAGECOUNTER INTEGER, ZREMOVED INTEGER, ZSESSIONTYPE INTEGER, ZSPOTLIGHTSTATUS INTEGER, ZUNREADCOUNT INTEGER, ZGROUPINFO INTEGER, ZLASTMESSAGE INTEGER, ZPROPERTIES INTEGER, ZLASTMESSAGEDATE TIMESTAMP, ZLOCATIONSHARINGENDDATE TIMESTAMP, ZCONTACTIDENTIFIER VARCHAR, ZCONTACTJID VARCHAR, ZETAG VARCHAR, ZLASTMESSAGETEXT VARCHAR, ZPARTNERNAME VARCHAR, ZSAVEDINPUT VARCHAR );
CREATE TABLE ZWAMESSAGE ( Z_PK INTEGER PRIMARY KEY, Z_ENT INTEGER, Z_OPT INTEGER, ZCHILDMESSAGESDELIVEREDCOUNT INTEGER, ZCHILDMESSAGESPLAYEDCOUNT INTEGER, ZCHILDMESSAGESREADCOUNT INTEGER, ZDATAITEMVERSION INTEGER, ZDOCID INTEGER, ZENCRETRYCOUNT INTEGER, ZFILTEREDRECIPIENTCOUNT INTEGER, ZFLAGS INTEGER, ZGROUPEVENTTYPE INTEGER, ZISFROMME INTEGER, ZMESSAGEERRORSTATUS INTEGER, ZMESSAGESTATUS INTEGER, ZMESSAGETYPE INTEGER, ZSORT INTEGER, ZSPOTLIGHTSTATUS INTEGER, ZSTARRED INTEGER, ZCHATSESSION INTEGER, ZGROUPMEMBER INTEGER, ZLASTSESSION INTEGER, ZMEDIAITEM INTEGER, ZMESSAGEINFO INTEGER, ZPARENTMESSAGE INTEGER, ZMESSAGEDATE TIMESTAMP, ZSENTDATE TIMESTAMP, ZFROMJID VARCHAR, ZMEDIASECTIONID VARCHAR, ZPHASH VARCHAR, ZPUSHNAME VARCHAR, ZSTANZAID VARCHAR, ZTEXT VARCHAR, ZTOJID VARCHAR );
CREATE TABLE ZWAGROUPMEMBER ( Z_PK INTEGER PRIMARY KEY, Z_ENT INTEGER, Z_OPT INTEGER, ZCONTACTABID INTEGER, ZISACTIVE INTEGER, ZISADMIN INTEGER, ZSENDERKEYSENT INTEGER, ZCHATSESSION INTEGER, ZRECENTGROUPCHAT INTEGER, ZCONTACTIDENTIFIER VARCHAR, ZCONTACTNAME VARCHAR, ZFIRSTNAME VARCHAR, ZMEMBERJID VARCHAR );
CREATE TABLE ZWAMEDIAITEM ( Z_PK INTEGER PRIMARY KEY, Z_ENT INTEGER, Z_OPT INTEGER, ZCLOUDSTATUS INTEGER, ZFILESIZE INTEGER, ZMEDIAORIGIN INTEGER, ZMOVIEDURATION INTEGER, ZMESSAGE INTEGER, ZASPECTRATIO FLOAT, ZHACCURACY FLOAT, ZLATITUDE FLOAT, ZLONGITUDE FLOAT, ZMEDIAURLDATE TIMESTAMP, ZAUTHORNAME VARCHAR, ZCOLLECTIONNAME VARCHAR, ZMEDIALOCALPATH VARCHAR, ZMEDIAURL VARCHAR, ZTHUMBNAILLOCALPATH VARCHAR, ZTITLE VARCHAR, ZVCARDNAME VARCHAR, ZVCARDSTRING VARCHAR, ZXMPPTHUMBPATH VARCHAR, ZMEDIAKEY BLOB, ZMETADATA BLOB );
CREATE TABLE ZWACHATPUSHCONFIG ( Z_PK INTEGER PRIMARY KEY, Z_ENT INTEGER, Z_OPT INTEGER, ZALERTS INTEGER, ZMUTEDUNTIL TIMESTAMP, ZJID VARCHAR, ZRINGTONE VARCHAR, ZSOUND VARCHAR );
CREATE TABLE ZWAPROFILEPUSHNAME ( Z_PK INTEGER PRIMARY KEY, Z_ENT INTEGER, Z_OPT INTEGER, ZJID VARCHAR, ZPUSHNAME VARCHAR );
CREATE TABLE ZWAVCARDMENTION ( Z_PK INTEGER PRIMARY KEY, Z_ENT INTEGER, Z_OPT INTEGER, ZISFROMME INTEGER, ZTRUSTEDWHENINDEXED INTEGER, ZMEDIAITEM INTEGER, ZDATE TIMESTAMP, ZSENDERJID VARCHAR, ZWHATSAPPID VARCHAR );
`
const CONTACTS_SCHEMA = `
CREATE TABLE ZWAADDRESSBOOKCONTACT ( Z_PK INTEGER PRIMARY KEY, Z_ENT INTEGER, Z_OPT INTEGER, ZDISAPPEARINGMODEDURATION INTEGER, ZPHONESTATUS INTEGER, ZSECTIONSORT INTEGER, ZSORT INTEGER, ZSOURCE INTEGER, ZSPOTLIGHTSTATUS INTEGER, ZSYNCPOLICY INTEGER, ZSYNCWITHSERVERSTATE INTEGER, ZABOUTEXPIRATIONTIMESTAMP TIMESTAMP, ZABOUTTIMESTAMP TIMESTAMP, ZDISAPPEARINGMODETIMESTAMP TIMESTAMP, ZLASTUPDATED TIMESTAMP, ZABOUTEMOJI VARCHAR, ZABOUTTEXT VARCHAR, ZBUSINESSNAME VARCHAR, ZFULLNAME VARCHAR, ZGIVENNAME VARCHAR, ZHIGHLIGHTEDNAME VARCHAR, ZIDENTIFIER VARCHAR, ZINTEROPJID VARCHAR, ZLASTNAME VARCHAR, ZLID VARCHAR, ZLIDHASH VARCHAR, ZLOCALIZEDPHONENUMBER VARCHAR, ZNOTES VARCHAR, ZPHONENUMBER VARCHAR, ZPHONENUMBERLABEL VARCHAR, ZPNHASH VARCHAR, ZSEARCHTOKENLIST VARCHAR, ZSECTIONTITLE VARCHAR, ZUNIQUEID VARCHAR, ZUSERNAME VARCHAR, ZWHATSAPPID VARCHAR, ZDEVICELIST BLOB );
`
const CALLS_SCHEMA = `
CREATE TABLE ZWACDCALLEVENT ( Z_PK INTEGER PRIMARY KEY, Z_ENT INTEGER, Z_OPT INTEGER, ZBYTESRECEIVED INTEGER, ZBYTESSENT INTEGER, ZISBOTGROUPCALL INTEGER, ZISLIGHTWEIGHT INTEGER, ZOUTCOME INTEGER, Z1CALLEVENTS INTEGER, Z_FOK_1CALLEVENTS INTEGER, ZDATE TIMESTAMP, ZDURATION FLOAT, ZCALLIDSTRING VARCHAR, ZGROUPCALLCREATORUSERJIDSTRING VARCHAR, ZGROUPJIDSTRING VARCHAR, ZREMINDERID VARCHAR, ZSCHEDULEDID VARCHAR );
CREATE TABLE ZWACDCALLEVENTPARTICIPANT ( Z_PK INTEGER PRIMARY KEY, Z_ENT INTEGER, Z_OPT INTEGER, ZOUTCOME INTEGER, Z1PARTICIPANTS INTEGER, Z_FOK_1PARTICIPANTS INTEGER, ZJIDSTRING VARCHAR );
CREATE TABLE ZWAAGGREGATECALLEVENT ( Z_PK INTEGER PRIMARY KEY, Z_ENT INTEGER, Z_OPT INTEGER, ZINCOMING INTEGER, ZMISSED INTEGER, ZMISSEDREASON INTEGER, ZVIDEO INTEGER, ZFIRSTDATE TIMESTAMP, ZLINKTOKEN VARCHAR );
`
const BIZ_SCHEMA = `CREATE TABLE ZWABIZPROFILEDATA ( Z_PK INTEGER PRIMARY KEY, Z_ENT INTEGER, Z_OPT INTEGER, ZFLAGS INTEGER, ZJID VARCHAR, ZBUSINESSDESCRIPTION VARCHAR, ZVERTICAL VARCHAR );`

export const NOW = Date.UTC(2026, 11, 1, 12) // Tuesday 1 December 2026, noon UTC
export const SECRET = 'the-text-of-a-message-that-must-never-be-read'
export const ME = { phone: '440000000001@s.whatsapp.net', lid: '900000000001@lid' }
const phone = (i: number) => `4477000000${String(i).padStart(2, '0')}@s.whatsapp.net`
const lid = (i: number) => `8000000000${String(i).padStart(2, '0')}@lid`
export const P = {
  ana: { phone: phone(1), lid: lid(1) }, ben: { phone: phone(2), lid: lid(2) }, cara: { phone: phone(3), lid: lid(3) },
  fay: { phone: phone(4), lid: lid(4) }, gus: { phone: phone(5), lid: lid(5) }, dev: { phone: phone(6), lid: lid(6) },
  shop: { phone: phone(7), lid: lid(7) }, hal: { lid: lid(8) }, eve: { lid: lid(9) }, moe: { lid: lid(10) }, zed: { lid: lid(11) },
  sam1: { phone: phone(12), lid: lid(12) }, sam2: { phone: phone(13), lid: lid(13) },
}

const MONDAY = Date.UTC(2026, 10, 30) // the Monday of NOW's week
const apple = (ms: number) => ms / 1000 - 978307200
// `weeksAgo` Mondays back, then `day` days (0 Monday .. 6 Sunday), at hour:minute UTC.
export const at = (weeksAgo: number, day: number, hour: number, minute = 0) => MONDAY - weeksAgo * 7 * 86400_000 + day * 86400_000 + hour * 3600_000 + minute * 60_000

// The metadata blob of a reply: protobuf field 6 = the quoted author's jid.
const quoting = (jid: string) => {
  const b = new TextEncoder().encode(jid)
  return new Uint8Array([0x08, 0x01, 0x32, b.length, ...b, 0x18, 0x02])
}

export function fakeWhatsAppDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'waffles-wa-db-'))
  const chat = new Database(join(dir, 'ChatStorage.sqlite'), { create: true })
  chat.exec(CHAT_SCHEMA)
  let pk = 0
  const session = chat.query('insert into ZWACHATSESSION (Z_PK, ZSESSIONTYPE, ZCONTACTJID, ZCONTACTIDENTIFIER, ZPARTNERNAME, ZARCHIVED, ZREMOVED) values (?, ?, ?, ?, ?, 0, 0)')
  const newSession = (type: number, jid: string, other: string | null, name: string) => { session.run(++pk, type, jid, other, name); return pk }
  const media = chat.query('insert into ZWAMEDIAITEM (Z_PK, ZMESSAGE, ZMETADATA) values (?, ?, ?)')
  const message = chat.query('insert into ZWAMESSAGE (Z_PK, ZCHATSESSION, ZISFROMME, ZMESSAGETYPE, ZMESSAGEDATE, ZTEXT, ZSTANZAID, ZGROUPMEMBER, ZMEDIAITEM, ZSTARRED) values (?, ?, ?, ?, ?, ?, ?, ?, ?, 0)')
  let mk = 0
  const say = (s: number, me: boolean, ts: number, o: { type?: number; member?: number; quote?: string } = {}) => {
    const id = ++mk
    if (o.quote) media.run(id, id, quoting(o.quote))
    message.run(id, s, me ? 1 : 0, o.type ?? 0, apple(ts), o.type ? null : SECRET, `STANZA${id}`, o.member ?? null, o.quote ? id : null)
  }
  // `each` messages from both sides, a minute apart, starting with them.
  const chatter = (s: number, ts: number, each: number, quote?: string) => {
    for (let i = 0; i < each; i++) { say(s, false, ts + i * 120_000, i === 0 && quote ? { quote } : {}); say(s, true, ts + i * 120_000 + 60_000) }
  }
  const member = chat.query('insert into ZWAGROUPMEMBER (Z_PK, ZCHATSESSION, ZMEMBERJID, ZISACTIVE, ZCONTACTNAME) values (?, ?, ?, ?, ?)')
  let gk = 0
  const join_ = (s: number, jid: string, name: string, active = 1) => { member.run(++gk, s, jid, active, name); return gk }

  // ── Direct chats ───────────────────────────────────────────────────────
  const anaPhone = newSession(0, P.ana.phone, P.ana.lid, 'Ana Lima')
  const anaLid = newSession(0, P.ana.lid, P.ana.phone, 'Ana Lima')
  for (let w = 1; w <= 30; w++) chatter(w % 2 ? anaPhone : anaLid, at(w, 5, 20), 5, w === 3 ? ME.lid : undefined) // Saturday evenings
  say(anaPhone, false, at(2, 5, 21), { type: 59 }) // a call notice that CallHistory also has
  say(anaPhone, false, at(20, 5, 21), { type: 59 }) // and one from before CallHistory starts
  say(anaPhone, false, at(1, 5, 22), { type: 6 }) // a system notice: not a message

  const ben = newSession(0, P.ben.lid, P.ben.phone, 'Ben Okoro')
  for (let w = 1; w <= 8; w++) chatter(ben, at(w, 2, 10), 4, w === 2 ? ME.lid : undefined) // Wednesday mornings

  const cara = newSession(0, P.cara.phone, P.cara.lid, 'Cara Diaz')
  chatter(cara, at(28, 5, 11), 15); chatter(cara, at(28, 6, 11), 15)

  const fay = newSession(0, P.fay.phone, P.fay.lid, 'Fay Lima')
  chatter(fay, at(2, 5, 9), 3); chatter(fay, at(5, 5, 9), 3)

  const gus = newSession(0, P.gus.phone, P.gus.lid, 'Gus Park')
  for (let w = 26; w <= 30; w++) chatter(gus, at(w, 5, 15), 5)

  const shop = newSession(0, P.shop.phone, P.shop.lid, 'Parcel Shop')
  for (let i = 0; i < 20; i++) say(shop, false, at(1 + i, 1, 8))

  const hal = newSession(0, P.hal.lid, null, '‪+44 7700 900123‬')
  say(hal, false, at(3, 3, 14))

  for (const [i, s] of [P.sam1, P.sam2].entries()) chatter(newSession(0, s.phone, s.lid, 'Sam Reed'), at(6 + i, 5, 16), 2)

  for (let i = 0; i < 6; i++) { const s = newSession(0, lid(40 + i), null, `Light ${i}`); chatter(s, at(10 + i, 5, 13), 2) }

  const self = newSession(0, ME.phone, ME.lid, 'You')
  for (let i = 0; i < 5; i++) say(self, true, at(1 + i, 0, 7))

  // ── Groups ─────────────────────────────────────────────────────────────
  const g1 = newSession(1, '120363000000000001@g.us', null, 'Five of us')
  join_(g1, ME.lid, 'You')
  const anaG1 = join_(g1, P.ana.lid, 'Ana Lima')
  const devG1 = join_(g1, P.dev.lid, 'Dev Rao')
  join_(g1, lid(60), 'X One'); join_(g1, lid(61), 'X Two')
  for (let i = 0; i < 3; i++) {
    say(g1, false, at(2 + i, 4, 19), { member: devG1, quote: ME.lid }) // Dev replies to me
    say(g1, true, at(2 + i, 4, 19, 5), { quote: P.dev.lid }) // and I to Dev
    say(g1, false, at(2 + i, 4, 19, 9), { member: anaG1 })
  }
  const g2 = newSession(1, '120363000000000002@g.us', null, 'Three of us')
  join_(g2, ME.lid, 'You')
  const anaG2 = join_(g2, P.ana.lid, 'Ana Lima')
  join_(g2, lid(62), 'Y One')
  say(g2, false, at(4, 6, 12), { member: anaG2 }); say(g2, true, at(4, 6, 12, 3))

  const g3 = newSession(1, '120363000000000003@g.us', null, 'Eighty people')
  join_(g3, ME.lid, 'You'); join_(g3, P.eve.lid, 'Eve Stone')
  for (let i = 0; i < 78; i++) join_(g3, `7000000000${String(i).padStart(2, '0')}@lid`, `Crowd ${i}`)

  const g4 = newSession(1, '120363000000000004@g.us', null, 'Twenty people')
  join_(g4, ME.lid, 'You'); join_(g4, P.moe.lid, 'Moe Hart')
  for (let i = 0; i < 18; i++) join_(g4, `7100000000${String(i).padStart(2, '0')}@lid`, `Club ${i}`)

  const g5 = newSession(1, '120363000000000005@g.us', null, 'A group I left')
  join_(g5, ME.lid, 'You', 0); join_(g5, P.zed.lid, 'Zed Moon'); join_(g5, lid(63), 'Z Two')
  chat.close()

  // ── Saved contacts: phone ↔ lid, names ─────────────────────────────────
  const contacts = new Database(join(dir, 'ContactsV2.sqlite'), { create: true })
  contacts.exec(CONTACTS_SCHEMA)
  const saved = contacts.query('insert into ZWAADDRESSBOOKCONTACT (ZFULLNAME, ZLID, ZWHATSAPPID, ZPHONENUMBER, ZSOURCE) values (?, ?, ?, ?, 1)')
  for (const [name, who] of [['Ana Lima', P.ana], ['Ben Okoro', P.ben], ['Cara Diaz', P.cara], ['Fay Lima', P.fay], ['Gus Park', P.gus], ['Dev Rao', P.dev], ['Sam Reed', P.sam1], ['Sam Reed', P.sam2]] as const) {
    saved.run(name, who.lid, who.phone, `+${who.phone.split('@')[0]}`)
  }
  contacts.close()

  // ── Calls ──────────────────────────────────────────────────────────────
  const calls = new Database(join(dir, 'CallHistory.sqlite'), { create: true })
  calls.exec(CALLS_SCHEMA)
  let ck = 0
  const call = (jid: string, ts: number, outcome = 0, duration = 300) => {
    const id = ++ck
    calls.query('insert into ZWAAGGREGATECALLEVENT (Z_PK, ZINCOMING, ZMISSED, ZVIDEO, ZFIRSTDATE) values (?, 0, 0, 0, ?)').run(id, apple(ts))
    calls.query('insert into ZWACDCALLEVENT (Z_PK, ZOUTCOME, Z1CALLEVENTS, ZDATE, ZDURATION) values (?, ?, ?, ?, ?)').run(id, outcome, id, apple(ts), duration)
    calls.query('insert into ZWACDCALLEVENTPARTICIPANT (Z_PK, Z1PARTICIPANTS, ZJIDSTRING) values (?, ?, ?)').run(id, id, jid)
  }
  call(P.ana.lid, at(2, 5, 21, 1)) // the same call as her chat's notice, a minute apart
  for (const w of [1, 3, 4, 6]) call(P.ana.lid, at(w, 6, 18))
  for (const w of [1, 2, 3, 4, 5]) call(P.fay.lid, at(w, 6, 17))
  for (const w of [1, 2, 3]) call(P.fay.lid, at(w, 2, 20), 1, 0) // unanswered
  call(P.ben.lid, at(3, 2, 11))
  calls.close()

  mkdirSync(join(dir, 'Biz'))
  const biz = new Database(join(dir, 'Biz', 'Biz.sqlite'), { create: true })
  biz.exec(BIZ_SCHEMA)
  biz.query('insert into ZWABIZPROFILEDATA (ZJID) values (?)').run(P.shop.phone)
  biz.close()
  return dir
}
