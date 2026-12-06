import { describe, expect, it } from 'vitest'
import { clip, documentTitle, routeMeta } from './pageMeta'

describe('routeMeta', () => {
  it.each([
    ['/', 'Research grants', true],
    ['/grants/grant-79b31b24806d8e55', 'Grant', true],
    ['/payments', 'Payments', true],
    ['/payments/', 'Payments', true],
    ['/providers', 'Model providers', true],
    ['/providers/apply', 'Apply as a provider', true],
    ['/lab', 'Apply as a lab', true],
    ['/labs/perparena.labs.probono.eth', 'Lab usage', true],
    ['/agents', 'Donor agents', true],
    ['/donor/apply', 'Apply to donate', true],
    ['/donor', 'Your giving', false],
    ['/lab/workspace', 'Lab workspace', false],
    ['/connect/ABCD-1234', 'Connect an agent', false],
    ['/owner', 'Agent owner', false],
    ['/no/such/page', 'Page not found', false],
  ])('%s → %s (index: %s)', (path, title, index) => {
    const meta = routeMeta(path)
    expect(meta.title).toBe(title)
    expect(meta.index).toBe(index)
    expect(meta.description.length).toBeGreaterThan(50)
    expect(meta.description.length).toBeLessThanOrEqual(160)
  })

  it('names the site after the page', () => {
    expect(documentTitle('Payments')).toBe('Payments · Probono')
  })
})

describe('clip', () => {
  it('keeps short text and folds its whitespace', () => {
    expect(clip('  A  grant\nabout  proteins. ')).toBe('A grant about proteins.')
  })

  it('cuts long text at a word, within the limit', () => {
    const text = 'word '.repeat(60)
    const clipped = clip(text, 40)
    expect(clipped.length).toBeLessThanOrEqual(40)
    expect(clipped.endsWith('word…')).toBe(true)
  })
})
