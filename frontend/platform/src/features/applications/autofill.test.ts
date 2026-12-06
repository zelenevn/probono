import { describe, expect, it } from 'vitest'
import {
  labelFromWebsite,
  modelIds,
  modelsUrl,
  slugify,
  suggestLabel,
  tidyGateway,
  tidyWebsite,
} from './autofill'

describe('the name label suggestion', () => {
  it('slugs a name to lowercase letters, digits and single hyphens', () => {
    expect(slugify('Node A Compute')).toBe('node-a-compute')
    expect(slugify('Halvorsen Genomics Lab')).toBe('halvorsen-genomics-lab')
    expect(slugify('  Café Ångström & Co. ')).toBe('cafe-angstrom-and-co')
    expect(slugify('AI')).toBe('')
    expect(slugify('x'.repeat(40))).toHaveLength(32)
    expect(slugify(`${'a'.repeat(31)} b`)).toBe('a'.repeat(31))
  })

  it('reads a label from a website, without www or the top-level domain', () => {
    expect(labelFromWebsite('https://www.node-a.org/about')).toBe('node-a')
    expect(labelFromWebsite('genomics.uni.edu')).toBe('genomics-uni')
    expect(labelFromWebsite('not a url')).toBe('')
  })

  it('prefers the name, then the website', () => {
    expect(suggestLabel('Northwind Science Fund', 'https://northwind.org')).toBe(
      'northwind-science-fund',
    )
    expect(suggestLabel('', 'https://northwind.org')).toBe('northwind')
    expect(suggestLabel('', '')).toBe('')
  })
})

describe('web addresses', () => {
  it('adds https:// to a bare host and leaves the rest', () => {
    expect(tidyWebsite('example.org')).toBe('https://example.org')
    expect(tidyWebsite('http://example.org')).toBe('http://example.org')
    expect(tidyWebsite('hello')).toBe('hello')
  })

  it('ends a gateway address at /v1 unless it has its own path', () => {
    expect(tidyGateway('gateway.example.org')).toBe('https://gateway.example.org/v1')
    expect(tidyGateway('https://gateway.example.org/')).toBe('https://gateway.example.org/v1')
    expect(tidyGateway('https://gateway.example.org/v1/')).toBe('https://gateway.example.org/v1')
    expect(tidyGateway('https://example.org/probono/v1')).toBe('https://example.org/probono/v1')
  })

  it('finds the model list and reads its ids', () => {
    expect(modelsUrl('https://gateway.example.org/v1/')).toBe(
      'https://gateway.example.org/v1/models',
    )
    expect(modelsUrl('ftp://x.org')).toBeNull()
    expect(modelIds({ object: 'list', data: [{ id: 'a' }, { id: 'b' }, { id: 'a' }, {}] })).toEqual(
      ['a', 'b'],
    )
    expect(modelIds({ error: 'no' })).toBeNull()
  })
})
