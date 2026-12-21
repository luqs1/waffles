// A new `waffles mcp` (local MCP) answered by an older node, one from before
// the person lookup and waffles_feedback existed: the tools say what to do, not
// "Unknown method".

import { describe, expect, test } from 'bun:test'
import { Client } from '@modelcontextprotocol/client'
import { InMemoryTransport } from '@modelcontextprotocol/server'
import { createMcpServer } from '../src/mcp'

class Unknown extends Error { code = 'unknown_method' }

async function connect(call: (method: string, params: any) => Promise<unknown>) {
  const server = createMcpServer({ call: call as any, home: '/nonexistent', origin: 'http://localhost:1' })
  const [a, b] = InMemoryTransport.createLinkedPair()
  await server.connect(a)
  const client = new Client({ name: 'claude-ai', version: 'test' })
  await client.connect(b)
  return (name: string, args: Record<string, unknown> = {}) => client.callTool({ name, arguments: args }) as Promise<any>
}

describe('new local MCP, old node', () => {
  // What an old node (02f15d6) says for a method it doesn't have.
  const oldNode = async (method: string) => {
    if (method === 'person' || method === 'feedback') throw new Unknown(`Unknown method "${method}".`)
    return { items: [], showing: 0, total: 0 }
  }

  test('waffles_contacts with who and waffles_feedback say the app on this computer is older, and what to do', async () => {
    const call = await connect(oldNode)
    for (const [tool, args, what] of [['waffles_contacts', { who: 'Priya' }, 'Looking people up'], ['waffles_feedback', { text: 'hi' }, 'Sending feedback']] as const) {
      const r = await call(tool, args)
      expect(r.isError).toBe(true)
      const text = r.content[0].text
      expect(text).toStartWith(`${what} needs a newer Waffles on this computer`)
      expect(text).toContain('Quit and reopen the Waffles desktop app')
      expect(text).not.toContain('Unknown method')
      expect(r.structuredContent.error.code).toBe('node_too_old')
    }
    // Tools the old node has still work.
    expect((await call('waffles_contacts', {})).isError).toBeFalsy()
  })

  test('other errors from a current node pass through unchanged', async () => {
    const call = await connect(async () => { const e: any = new Error('Who? Pass part of a name.'); e.code = 'bad_request'; throw e })
    const r = await call('waffles_contacts', { who: 'x' })
    expect(r.content[0].text).toBe('Who? Pass part of a name.')
  })
})
