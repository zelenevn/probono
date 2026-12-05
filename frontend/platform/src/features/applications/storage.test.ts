import { describe, expect, it } from 'vitest'
import { rememberApplication, rememberedApplications } from './storage'

const memory = (): Storage => {
  const data = new Map<string, string>()
  return {
    get length() {
      return data.size
    },
    clear: () => data.clear(),
    getItem: (k) => data.get(k) ?? null,
    key: (i) => [...data.keys()][i] ?? null,
    removeItem: (k) => void data.delete(k),
    setItem: (k, v) => void data.set(k, v),
  }
}

describe('remembered applications', () => {
  it('keeps the newest first, once per id', () => {
    const store = memory()
    rememberApplication({ id: 'app-1', role: 'lab' }, store, new Date('2026-12-05T10:00:00Z'))
    rememberApplication({ id: 'app-2', role: 'donor' }, store, new Date('2026-12-05T11:00:00Z'))
    rememberApplication({ id: 'app-1', role: 'lab' }, store, new Date('2026-12-05T12:00:00Z'))
    expect(rememberedApplications(store).map((a) => a.id)).toEqual(['app-1', 'app-2'])
  })

  it('survives blocked or corrupt storage', () => {
    const blocked = memory()
    blocked.getItem = () => {
      throw new Error('SecurityError')
    }
    blocked.setItem = () => {
      throw new Error('SecurityError')
    }
    expect(rememberedApplications(blocked)).toEqual([])
    expect(() => rememberApplication({ id: 'a', role: 'lab' }, blocked)).not.toThrow()
    const corrupt = memory()
    corrupt.setItem('probono.applications', '{"not":"a list"}')
    expect(rememberedApplications(corrupt)).toEqual([])
  })
})
