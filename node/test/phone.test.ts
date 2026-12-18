import { describe, expect, test } from 'bun:test'
import { formatPairCode, normalisePhone } from '../src/bridges/phone'

describe('normalisePhone', () => {
  test('international forms become +digits', () => {
    expect(normalisePhone('+44 7700 900000')).toEqual({ ok: true, digits: '447700900000', display: '+447700900000' })
    expect(normalisePhone('0044 7700-900000')).toMatchObject({ ok: true, display: '+447700900000' })
    expect(normalisePhone('+1 (415) 555-0100')).toMatchObject({ ok: true, display: '+14155550100' })
    expect(normalisePhone('971501234567')).toMatchObject({ ok: true, display: '+971501234567' })
  })
  test('a local number, or not a number, is refused with a reason', () => {
    expect(normalisePhone('07700 900000')).toEqual({ ok: false, message: 'Start with your country code, like +44.' })
    expect(normalisePhone('')).toMatchObject({ ok: false })
    expect(normalisePhone('12345')).toMatchObject({ ok: false })
    expect(normalisePhone('1234567890123456')).toMatchObject({ ok: false })
    expect(normalisePhone(undefined)).toMatchObject({ ok: false })
  })
})

describe('formatPairCode', () => {
  test('shows the code the way WhatsApp does', () => {
    expect(formatPairCode('abcd1234')).toBe('ABCD-1234')
    expect(formatPairCode('ABCD-1234')).toBe('ABCD-1234')
    expect(formatPairCode('odd')).toBe('ODD')
  })
})
