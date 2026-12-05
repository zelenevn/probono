import { describe, expect, it } from 'vitest'
import { clearDraft, readDraft, saveDraft } from './draft'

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

const empty = { name: '', website: '', label: '' }

describe('application form draft', () => {
  it('restores what was typed, until it is cleared', () => {
    const store = memory()
    saveDraft('probono.apply.lab', { ...empty, name: 'Perparena', label: 'perparena' }, store)
    expect(readDraft('probono.apply.lab', empty, store)).toEqual({
      name: 'Perparena',
      website: '',
      label: 'perparena',
    })
    clearDraft('probono.apply.lab', store)
    expect(readDraft('probono.apply.lab', empty, store)).toEqual(empty)
  })

  it('keeps only the form fields with string values', () => {
    const store = memory()
    store.setItem('probono.apply.lab', JSON.stringify({ name: 'Lab', label: 7, extra: 'x' }))
    expect(readDraft('probono.apply.lab', empty, store)).toEqual({ ...empty, name: 'Lab' })
  })

  it('survives blocked or corrupt storage', () => {
    const blocked = memory()
    blocked.getItem = () => {
      throw new Error('SecurityError')
    }
    blocked.setItem = () => {
      throw new Error('SecurityError')
    }
    blocked.removeItem = () => {
      throw new Error('SecurityError')
    }
    expect(readDraft('k', empty, blocked)).toEqual(empty)
    expect(() => saveDraft('k', empty, blocked)).not.toThrow()
    expect(() => clearDraft('k', blocked)).not.toThrow()
    const corrupt = memory()
    corrupt.setItem('k', 'not json')
    expect(readDraft('k', empty, corrupt)).toEqual(empty)
  })
})
