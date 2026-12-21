// Choosing which chats come in (node/src/bridges/choice.ts has the rule).
// Everything is connected unless switched off, one-to-one chats and groups alike.
//
// One dialog, two ways in:
//   connecting a personal source (WhatsApp, Discord): it shows what is coming
//     in while it comes in, every chat ticked, each one switchable. Closing it
//     or Done leaves everything connected.
//   later, from the + menu, for any source ("Chats · N of M connected").
// The list comes from `settings {action: "chats"}`; Save sends
// `settings {action: "change", changes: {chats}, confirm: true}`: the panel is
// the person, so their click is the yes.

const RECENT_DAYS = 30

export function chatsPicker({ conn, getS, esc, when, rerender, flash, note }) {
  let g = null // { network, phase, rows, orig: Set, sel: Set, q, error, connecting }
  const name = (n) => getS().bridges?.[n]?.name || { whatsapp: 'WhatsApp', slack: 'Slack', discord: 'Discord', teams: 'Teams', email: 'Email' }[n] || n
  const count = (n) => Number(n || 0).toLocaleString()
  const plural = (n, one, many) => `${count(n)} ${n === 1 ? one : many}`

  async function load() {
    const network = g.network
    try {
      const r = await conn.call('settings', { action: 'chats', network, limit: 2000 })
      if (g?.network !== network) return
      const rows = r?.chats || []
      const on = rows.filter((x) => x.connected).map((x) => x.id)
      // New chats that appeared since opening come in ticked; what the person changed stays changed.
      const sel = g.rows.length ? new Set([...g.sel, ...on.filter((id) => !g.orig.has(id) && !g.rows.some((x) => x.id === id))]) : new Set(on)
      g = { ...g, phase: g.phase === 'saving' ? 'saving' : 'pick', rows, orig: new Set(on), sel }
    } catch (e) {
      if (g && !g.rows.length) g = { ...g, phase: 'error', error: e.message || 'Couldn’t load your chats.' }
    }
    rerender()
  }
  let poll = null
  async function open(network, { connecting = false } = {}) {
    clearInterval(poll)
    g = { network, phase: 'loading', rows: [], orig: new Set(), sel: new Set(), q: '', error: '', connecting }
    rerender()
    await load()
    // While a source is connecting, its chats keep arriving: keep the list current.
    if (connecting) poll = setInterval(() => { if (!g || g.network !== network || !g.connecting) return clearInterval(poll); if (getS().bridges?.[network]?.importing || g.rows.length === 0) load() }, 2000)
  }
  const close = () => { clearInterval(poll); g = null; rerender() }
  const changes = () => {
    if (!g) return { connect: [], disconnect: [] }
    return { connect: [...g.sel].filter((id) => !g.orig.has(id)), disconnect: [...g.orig].filter((id) => !g.sel.has(id)) }
  }
  async function save() {
    if (!g || g.phase === 'saving') return
    const { connect, disconnect } = changes()
    if (!connect.length && !disconnect.length) return close()
    const network = g.network
    g.phase = 'saving'
    rerender()
    try {
      await conn.call('settings', { action: 'change', changes: { chats: { network, ...(connect.length ? { connect } : {}), ...(disconnect.length ? { disconnect } : {}) } }, confirm: true })
      clearInterval(poll)
      g = null
      flash?.('Saved')
    } catch (e) {
      if (g) { g.phase = 'pick'; g.error = e.message || 'That didn’t save.' }
    }
    rerender()
  }
  const recent = (x) => !!x.wroteRecently

  function rowsHTML() {
    const q = g.q.trim().toLowerCase()
    const rows = q ? g.rows.filter((x) => x.title.toLowerCase().includes(q)) : g.rows
    if (!rows.length) return `<p class="gp-none">${q ? `No chats match “${esc(g.q.trim())}”.` : 'No chats yet.'}</p>`
    return rows.map((x) => {
      const on = g.sel.has(x.id)
      const meta = [x.kind === 'group' ? (x.members ? `${count(x.members)} members` : 'Group') : 'One-to-one', x.muted ? 'Muted' : '', x.archived ? 'Archived' : '', recent(x) ? 'You wrote here' : ''].filter(Boolean).join(' · ')
      return `<button class="gp-row" role="checkbox" aria-checked="${on}" data-gp-toggle="${esc(x.id)}"><span class="gp-box">${on ? '<svg viewBox="0 0 12 12" width="10" height="10"><path d="M2.5 6.2 5 8.6 9.6 3.4" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg>' : ''}</span><span class="gp-b"><b>${esc(x.title)}</b><small>${esc(meta)}</small></span>${x.lastAt ? `<time>${esc(when(x.lastAt))}</time>` : ''}</button>`
    }).join('')
  }
  function bodyHTML() {
    if (g.phase === 'loading') return `<div class="lk-wait"><span class="ell"><i></i><i></i><i></i></span><p>Loading chats</p></div>`
    if (g.phase === 'error') return `<p class="lk-help"><span class="lk-err">${esc(g.error)}</span></p><div class="lk-a"><button class="btn-dark" data-chats="${esc(g.network)}">Try again</button></div>`
    const { connect, disconnect } = changes()
    const dms = g.rows.filter((x) => x.kind !== 'group').length
    const groups = g.rows.length - dms
    const on = g.rows.filter((x) => g.sel.has(x.id)).length
    const quick = (k, label, tip = '') => `<button class="gp-q-b" data-gp-quick="${k}" ${tip ? `title="${esc(tip)}"` : ''}>${label}</button>`
    const lede = g.connecting
      ? `Everything on ${esc(name(g.network))} comes into Waffles: ${plural(dms, 'one-to-one chat', 'one-to-one chats')} and ${plural(groups, 'group', 'groups')}. Switch off any you don’t want.`
      : 'Only the chats you leave on come into Waffles and to your AI.'
    return `<p class="gp-lede">${lede}</p>
      <input class="gp-q lk-in" placeholder="Search chats" aria-label="Search chats" autocomplete="off" value="${esc(g.q)}">
      <div class="gp-quick">${quick('all', 'All')}${quick('none', 'None')}${dms && groups ? quick('dms', 'Only one-to-one') + quick('groups', 'Only groups') : ''}${g.rows.some(recent) ? quick('recent', 'Recently written in', `Chats you wrote in during the last ${RECENT_DAYS} days`) : ''}</div>
      <div class="gp-n">${count(on)} of ${count(g.rows.length)} connected</div>
      <div class="gp-list" role="group" aria-label="Chats">${rowsHTML()}</div>
      ${disconnect.length ? `<p class="gp-warn">Chats you switch off are removed from Waffles, with their messages. Switch them on again to bring them back.</p>` : ''}
      ${g.error ? `<p class="lk-help"><span class="lk-err">${esc(g.error)}</span></p>` : ''}
      <div class="gp-a"><button class="btn-dark" data-gp-save="1" ${g.phase === 'saving' ? 'disabled' : ''}>${connect.length || disconnect.length ? 'Save' : 'Done'}</button></div>`
  }

  return {
    get open() { return g },
    openFor: open,
    close,
    dialogHTML(netGlyph, closeIcon) {
      const n = g.network
      const sub = g.connecting ? (note(n) || `${name(n)} is connected`) : ''
      return `<div class="lk gp" role="dialog" aria-label="${g.connecting ? `Connecting ${esc(name(n))}` : 'Choose chats'}">
        <div class="lk-head"><span class="mn-ic net-bg-${esc(n)}">${netGlyph(n, 15)}</span><b>${g.connecting ? `Connecting ${esc(name(n))}` : `${esc(name(n))} chats`}${sub ? `<span class="pc-mail">${esc(sub)}</span>` : ''}</b><button class="ib" data-gp-close="1" title="Close">${closeIcon}</button></div>
        ${bodyHTML()}
      </div>`
    },
    // The menu's line under a connected source: its chats, and how many come in.
    menuLine(n) {
      const s = getS().bridges?.[n]
      if (!s?.chats || s.status !== 'linked') return ''
      const k = s.chats
      return `<button class="mn-sub" data-chats="${esc(n)}"><span>Chats</span><small>${k.total != null ? `${count(k.connected)} of ${count(k.total)} connected` : 'Choose chats'}</small></button>`
    },
    // Clicks. True when it was ours.
    click(d) {
      if (d.chats) { open(d.chats); return true }
      if (!g) return false
      if (d.gpToggle) { g.sel.has(d.gpToggle) ? g.sel.delete(d.gpToggle) : g.sel.add(d.gpToggle); rerender(); return true }
      if (d.gpQuick) {
        const k = d.gpQuick
        g.sel = new Set(g.rows.filter((x) => k === 'all' || (k === 'dms' && x.kind !== 'group') || (k === 'groups' && x.kind === 'group') || (k === 'recent' && recent(x))).map((x) => x.id))
        rerender(); return true
      }
      if (d.gpSave) { save(); return true }
      if (d.gpClose) { close(); return true }
      return false
    },
    search(q) { if (g) { g.q = q; return true } return false },
    rowsHTML: () => (g ? rowsHTML() : ''),
  }
}
