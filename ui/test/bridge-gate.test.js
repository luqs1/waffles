import { expect, test } from 'bun:test'
import { bridgeUnavailable, probeBridge } from '../src/bridge-gate.js'

test('a missing waffles_bridge tool hides linking; other failures do not', () => {
  expect(bridgeUnavailable({ message: 'Tool waffles_bridge not found' })).toBe(true)
  expect(bridgeUnavailable({ message: 'MCP error -32602: Unknown tool: waffles_bridge' })).toBe(true)
  expect(bridgeUnavailable({ code: 'not_allowed', message: 'Not from here.' })).toBe(true)
  expect(bridgeUnavailable({ code: 'unknown_method', message: 'Unknown method bridge' })).toBe(true)
  expect(bridgeUnavailable({ code: 'not_set_up', message: "WhatsApp bridging isn't set up yet." })).toBe(false)
  expect(bridgeUnavailable({ code: 'bridge_down', message: "The WhatsApp bridge isn't running." })).toBe(false)
  expect(bridgeUnavailable(new Error('Failed to fetch'))).toBe(false)
})

test('probeBridge', async () => {
  expect(await probeBridge(async () => ({ status: 'unlinked' }))).toBe(true)
  expect(await probeBridge(async () => { throw Object.assign(new Error('Unknown tool: waffles_bridge'), { code: -32602 }) })).toBe(false)
  expect(await probeBridge(async () => { throw new Error('offline') })).toBe(true)
})
