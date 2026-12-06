import { describe, expect, it } from 'vitest'
import { readSpec, specBlocks } from './spec'

describe('specBlocks', () => {
  it('reads headings, paragraphs and lists, joining wrapped lines', () => {
    const text =
      '# Test grant\n\nA small test\nof the workspace.\n\n## Goal\n- one\n- two\n  continued\n\n1. first\n'
    expect(specBlocks(text)).toEqual([
      { kind: 'heading', level: 1, text: 'Test grant' },
      { kind: 'paragraph', text: 'A small test of the workspace.' },
      { kind: 'heading', level: 2, text: 'Goal' },
      { kind: 'list', items: ['one', 'two continued'] },
      { kind: 'list', items: ['first'] },
    ])
  })

  it('keeps markup as text', () => {
    expect(specBlocks('<script>x</script>')).toEqual([
      { kind: 'paragraph', text: '<script>x</script>' },
    ])
  })
})

describe('readSpec', () => {
  const body = new TextEncoder().encode('abc')
  // SHA-256 of "abc".
  const abc = 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad'
  const fetchFn = (async () => new Response(body)) as typeof fetch

  it('says whether the bytes match the hash on the request', async () => {
    await expect(readSpec('u', abc.toUpperCase(), undefined, fetchFn)).resolves.toMatchObject({
      text: 'abc',
      matches: true,
    })
    await expect(readSpec('u', '00', undefined, fetchFn)).resolves.toMatchObject({
      matches: false,
      actual: abc,
    })
  })

  it('fails on an HTTP error', async () => {
    const notFound = (async () => new Response('', { status: 404 })) as typeof fetch
    await expect(readSpec('u', abc, undefined, notFound)).rejects.toThrow('HTTP 404')
  })
})
