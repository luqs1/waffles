// The panel's side of the person-only gate (node/src/panel.ts): it carries the
// panel key on every call and approves the proposal exactly as it showed it.
import { expect, test } from 'bun:test'

globalThis.location ??= { search: '' }
const { panelKeeper, withShown, PANEL_META } = await import('../src/adapters.js')

test('the key from the UI resource goes on every call, and a fresh one from _meta replaces it', () => {
  const k = panelKeeper('wpk1.a.b.c')
  expect(k.args({ id: 'x' })).toEqual({ id: 'x', panel: 'wpk1.a.b.c' })
  k.take({ content: [], _meta: { [PANEL_META]: 'wpk1.d.e.f' } })
  expect(k.args({})).toEqual({ panel: 'wpk1.d.e.f' })
  k.take({ content: [] }) // no _meta: keep the one we have
  expect(k.key).toBe('wpk1.d.e.f')
  expect(panelKeeper(undefined).args({ a: 1 })).toEqual({ a: 1 }) // no key (demo): nothing added
})

test('approve carries the proposal as the panel has it; other calls are untouched', () => {
  const proposal = { label: 'Send it?', action: 'Send', payload: { kind: 'text', text: 'hi' } }
  const state = { assists: { a1: { id: 'a1', state: 'ready', proposal } } }
  expect(withShown(state, 'approve', { id: 'a1' })).toEqual({ id: 'a1', shown: proposal })
  expect(withShown(state, 'dismiss', { id: 'a1' })).toEqual({ id: 'a1' })
  expect(withShown(state, 'approve', { id: 'gone' })).toEqual({ id: 'gone' })
})
