import { describe, expect, it } from 'vitest'
import { filterProviders, parseStatusFilter } from './filter'
import { providerFixtures } from './fixtures'

const { providers } = providerFixtures
const names = (q: string, s = 'all') =>
  filterProviders(providers, q, parseStatusFilter(s)).map((p) => p.name.split('.')[0])

describe('filterProviders', () => {
  it('returns everything for an empty query', () => {
    expect(names('')).toHaveLength(providers.length)
  })
  it('matches names and models, case-insensitively', () => {
    expect(names('OPEN-models')).toEqual(['open-models'])
    expect(names('llama')).toEqual(['open-models'])
    expect(names('esmfold')).toEqual(['protein-fold'])
  })
  it('requires every term to match', () => {
    expect(names('llama deepseek')).toEqual(['open-models'])
    expect(names('llama esmfold')).toEqual([])
  })
  it('filters by status and ignores unknown status values', () => {
    expect(names('', 'delisted')).toEqual(['protein-fold'])
    expect(names('', 'active')).toHaveLength(3)
    expect(names('', 'bogus')).toHaveLength(providers.length)
  })
  it('keeps unresolved names under all and matches them by name only', () => {
    expect(names('gpu-batch')).toEqual(['gpu-batch'])
    expect(names('gpu-batch', 'active')).toEqual([])
  })
})
