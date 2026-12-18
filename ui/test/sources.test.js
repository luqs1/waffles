import { expect, test } from 'bun:test'
import { MORE_SOURCES, sourceRow } from '../src/sources.js'

test('Teams and email rows: none when the node has no such bridge', () => {
  expect(MORE_SOURCES).toEqual(['teams', 'email'])
  expect(sourceRow('email', undefined)).toBeNull()
  // bridgesState() names every network; without a bridge there is no mode.
  expect(sourceRow('email', { name: 'Email', status: 'unlinked' })).toBeNull()
})

test('a connected source shows its status', () => {
  expect(sourceRow('teams', { mode: 'local', status: 'linked', account: 'Contoso' })).toMatchObject({ linked: true, title: 'Teams', note: 'Reading Contoso' })
  expect(sourceRow('email', { mode: 'local', status: 'linked', accounts: [{ id: 'a', address: 'me@example.com', on: true }, { id: 'b', address: 'off@example.com', on: false }] })).toMatchObject({ linked: true, note: 'Reading me@example.com' })
  // The node's own note (importing, stalled, an error) wins.
  expect(sourceRow('teams', { mode: 'graph', status: 'linked' }, { note: 'Bringing in your Teams history: 1 of 9 messages' }).note).toBe('Bringing in your Teams history: 1 of 9 messages')
})

test('not connected: one click for the app on this computer, a terminal otherwise, and the Mac rule said plainly', () => {
  expect(sourceRow('teams', { mode: 'local', status: 'unlinked', available: true }, { THIS: 'this computer' })).toMatchObject({ here: true, note: 'Uses Teams on this computer' })
  expect(sourceRow('email', { mode: 'local', status: 'unlinked', available: true })).toMatchObject({ here: true, note: 'Uses Mail on this Mac' })
  expect(sourceRow('teams', { mode: 'graph', status: 'unlinked' })).toMatchObject({ here: false, note: 'Sign in from a terminal' })
  expect(sourceRow('email', { mode: 'local', status: 'unlinked', available: false })).toMatchObject({ here: false, note: 'Gmail: from a terminal' })
  expect(sourceRow('teams', { mode: 'local', status: 'unlinked', available: false, error: { code: 'teams_needs_app', message: 'x' } })).toMatchObject({ here: false, note: 'Needs Waffles for Mac' })
})
