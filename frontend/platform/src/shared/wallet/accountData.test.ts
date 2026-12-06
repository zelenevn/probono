import { describe, expect, it } from 'vitest'
import { forgetAccountData } from './accountData'

function memoryStorage(entries: Record<string, string>): Storage {
  const map = new Map(Object.entries(entries))
  return {
    get length() {
      return map.size
    },
    key: (index) => [...map.keys()][index] ?? null,
    getItem: (key) => map.get(key) ?? null,
    setItem: (key, value) => void map.set(key, value),
    removeItem: (key) => void map.delete(key),
    clear: () => map.clear(),
  }
}

const keys = (store: Storage) => Array.from({ length: store.length }, (_, i) => store.key(i))

describe('forgetAccountData', () => {
  it("forgets the account's applications, forms and runner sign-in, and nothing else", () => {
    const local = memoryStorage({
      'probono.applications': '[{"id":"app-1"}]',
      'pb-lab-workspace': '{}',
      'pb-theme': 'dark',
    })
    const session = memoryStorage({
      'probono.apply.lab': '{"labName":"Halvorsen Genomics Lab"}',
      'probono.apply.donor': '{}',
      'probono.runner-session': '{}',
      'pb-loader-seen': '1',
    })
    forgetAccountData(local, session)
    expect(keys(local)).toEqual(['pb-lab-workspace', 'pb-theme'])
    expect(keys(session)).toEqual(['pb-loader-seen'])
  })

  it('does nothing when storage is missing or blocked', () => {
    expect(() => forgetAccountData(null, null)).not.toThrow()
    const blocked = memoryStorage({})
    blocked.removeItem = () => {
      throw new Error('SecurityError')
    }
    Object.defineProperty(blocked, 'length', {
      get: () => {
        throw new Error('SecurityError')
      },
    })
    expect(() => forgetAccountData(blocked, blocked)).not.toThrow()
  })
})
