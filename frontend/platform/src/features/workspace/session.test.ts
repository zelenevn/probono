import { afterEach, beforeAll, describe, expect, it } from 'vitest'
import { readStoredSession, storeSession } from './session'

// Node has no window: a Map-backed sessionStorage is enough here.
beforeAll(() => {
  const data = new Map<string, string>()
  const storage = {
    getItem: (k: string) => data.get(k) ?? null,
    setItem: (k: string, v: string) => void data.set(k, v),
    removeItem: (k: string) => void data.delete(k),
    clear: () => data.clear(),
    get length() {
      return data.size
    },
  }
  Object.assign(globalThis, { window: { sessionStorage: storage } })
})

const session = {
  token: 'tok',
  accountId: '0.0.4823001',
  expiresAt: '2026-12-06T12:00:00Z',
}
const before = Date.parse('2026-12-06T11:00:00Z')
const after = Date.parse('2026-12-06T12:00:01Z')

describe('stored runner session', () => {
  afterEach(() => window.sessionStorage.clear())

  it('comes back after a reload until it expires', () => {
    storeSession(session)
    expect(readStoredSession(before)).toEqual(session)
  })

  it('is dropped once expired', () => {
    storeSession(session)
    expect(readStoredSession(after)).toBeNull()
    expect(window.sessionStorage.length).toBe(0)
  })

  it('is dropped when malformed', () => {
    window.sessionStorage.setItem('probono.runner-session', '{"token":""}')
    expect(readStoredSession(before)).toBeNull()
    window.sessionStorage.setItem('probono.runner-session', 'not json')
    expect(readStoredSession(before)).toBeNull()
  })

  it('is removed on sign-out', () => {
    storeSession(session)
    storeSession(null)
    expect(readStoredSession(before)).toBeNull()
  })
})
