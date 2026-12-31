import { expect, test } from 'bun:test'
import { repliesLine } from '../src/replies.js'

const finn = (count, at = 1000) => ({ chat: 'dm-finn', from: [{ id: 'finn', name: 'Finn Ng' }], count, at })

test('one line, however many replies: whose agent and how many times', () => {
  expect(repliesLine([])).toBe('')
  expect(repliesLine([finn(1)])).toBe('Finn’s agent replied')
  expect(repliesLine([finn(3)])).toBe('Finn’s agent replied 3 times')
  const maya = { chat: 'dm-maya', from: [{ id: 'maya', name: 'Maya' }], count: 1, at: 900 }
  expect(repliesLine([finn(2), maya])).toBe('Finn’s and Maya’s agents replied')
  const group = { chat: 'grp', from: [{ id: 'tom', name: 'Tom' }, { id: 'ana', name: 'Ana' }], count: 2, at: 800 }
  expect(repliesLine([finn(1), maya, group])).toBe('Finn’s, Maya’s and 2 others’ agents replied')
  expect(repliesLine([finn(1), maya, { ...group, from: [group.from[0]] }])).toBe('Finn’s, Maya’s and 1 other’s agents replied')
})

test('a name is its first word; one person is named once, however many chats', () => {
  expect(repliesLine([finn(1), { chat: 'grp', from: [{ id: 'finn', name: 'Finn Ng' }], count: 2, at: 1 }])).toBe('Finn’s agent replied 3 times')
  expect(repliesLine([{ chat: 'x', from: [{ id: 'z', name: '' }], count: 1, at: 1 }])).toBe('Someone’s agent replied')
})
