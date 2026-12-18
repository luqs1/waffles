// The ids Claude Code calls this plugin's tools by. The plugin's id is still
// "yapping" (an internal id, kept so existing installs update in place), so a
// tool it registers as `waffles_inbox` is called `mcp__yapping__waffles_inbox`.
// The same handlers also answer the MCP server's names ("waffles" server) and
// the yap_* names installs from before the rename still use.
export const PLUGIN_ID = 'yapping' // codemod:keep
export const TOOLS = ['inbox', 'read', 'send', 'propose'] as const
export const registeredName = (n: string) => `waffles_${n}`
export type ToolId = `mcp__${string}__${string}`
export const toolIds = (n: string): ToolId[] => [
  `mcp__${PLUGIN_ID}__${registeredName(n)}`, // what this plugin registers
  `mcp__waffles__waffles_${n}`,              // the waffles MCP server's tool
  `mcp__yapping__yap_${n}`,                  // codemod:keep  before the rename
]
