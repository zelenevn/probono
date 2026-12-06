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
    rememberApplication(
      { id: 'app-1', role: 'lab', account: '0.0.1' },
      store,
      new Date('2026-12-05T10:00:00Z'),
    )
    rememberApplication(
      { id: 'app-2', role: 'donor', account: '0.0.1' },
      store,
      new Date('2026-12-05T11:00:00Z'),
    )
    rememberApplication(
      { id: 'app-1', role: 'lab', account: '0.0.1' },
      store,
      new Date('2026-12-05T12:00:00Z'),
    )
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
    expect(() =>
      rememberApplication({ id: 'a', role: 'lab', account: '0.0.1' }, blocked),
    ).not.toThrow()
    const corrupt = memory()
    corrupt.setItem('probono.applications', '{"not":"a list"}')
    expect(rememberedApplications(corrupt)).toEqual([])
  })

  it('records the signing account and drops entries saved without one', () => {
    const store = memory()
    store.setItem(
      'probono.applications',
      JSON.stringify([{ id: 'old', role: 'lab', at: '2026-12-04T10:00:00Z' }]),
    )
    rememberApplication({ id: 'new', role: 'lab', account: '0.0.4823001' }, store)
    expect(rememberedApplications(store).map((a) => [a.id, a.account])).toEqual([
      ['new', '0.0.4823001'],
    ])
  })
})
