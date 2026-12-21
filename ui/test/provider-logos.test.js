import { expect, test } from 'bun:test'
import { ICON } from '../src/brand.js'
import { netGlyph } from '../src/icons.js'

test('the Waffles chat icon is the full app icon, background included', () => {
  const src = netGlyph('waffles').match(/src="([^"]+)"/)[1]
  const svg = decodeURIComponent(src.slice(src.indexOf(',') + 1))
  expect(svg).toBe(ICON)
  expect(svg).toContain('<rect width="240" height="240" rx="53" fill="#731615"/>')
})
