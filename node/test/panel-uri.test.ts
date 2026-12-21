import { expect, test } from 'bun:test'
import { PANEL_URI_BASE, isPanelUri, panelUri } from '../src/panel'

test('the panel URI follows the bundle: same bytes same URI, changed bytes a new one', () => {
  const a = panelUri('<html>one</html>')
  expect(a).toMatch(/^ui:\/\/waffles\/panel-[0-9a-f]{12}$/)
  expect(panelUri('<html>one</html>')).toBe(a)
  const b = panelUri('<html>two</html>')
  expect(b).not.toBe(a)
  expect(panelUri('<html>one</html>')).toBe(a)
  for (const u of [a, b, PANEL_URI_BASE]) expect(isPanelUri(u)).toBe(true)
  expect(isPanelUri('ui://waffles/other')).toBe(false)
  expect(isPanelUri('ui://yapping/sidebar')).toBe(false)
})
