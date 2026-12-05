import { config } from '@probono/shared'
import { describe, expect, it } from 'vitest'
import { json, notFound } from '../test/support/world.ts'
import {
  decodeAmounts,
  encodeGetAmountsOut,
  encodeSwap,
  evmAddressOf,
  ledgerSwappedSince,
  lookupSwap,
  quoteUsdcOut,
} from './saucerswap.ts'

const OUT_VECTOR =
  '0xd06ca61f0000000000000000000000000000000000000000000000000000000005f5e100000000000000000000000000000000000000000000000000000000000000004000000000000000000000000000000000000000000000000000000000000000020000000000000000000000000000000000000000000000000000000000003ad20000000000000000000000000000000000000000000000000000000000068cda'
const SWAP_VECTOR =
  '0x7ff36ab5000000000000000000000000000000000000000000000000000000000000b29900000000000000000000000000000000000000000000000000000000000000800000000000000000000000000000000000000000000000000000000000b311a0000000000000000000000000000000000000000000000000000000006b1337cc00000000000000000000000000000000000000000000000000000000000000020000000000000000000000000000000000000000000000000000000000003ad20000000000000000000000000000000000000000000000000000000000068cda'
const AMOUNTS_VECTOR =
  '0x000000000000000000000000000000000000000000000000000000000000002000000000000000000000000000000000000000000000000000000000000000020000000000000000000000000000000000000000000000000000000005f5e100000000000000000000000000000000000000000000000000000000000000b37f'

const DONOR = '0.0.11735456'
const TX = '0.0.11735456-1796421457-938767279'
const MIN_OUT = 45_721n

function fetchAnswering(answer: (url: string, init?: RequestInit) => Response): typeof fetch {
  return (async (input: string | URL | Request, init?: RequestInit) =>
    answer(String(input), init)) as typeof fetch
}

describe('router encoding', () => {
  it('matches the encodings ethers 6.17 produces', () => {
    expect(encodeGetAmountsOut(100_000_000n)).toBe(OUT_VECTOR)
    expect(encodeSwap(45_721n, evmAddressOf(DONOR), 1_796_421_580n)).toBe(SWAP_VECTOR)
    expect(decodeAmounts(AMOUNTS_VECTOR)).toEqual([100_000_000n, 45_951n])
  })

  it('refuses an address that is not 20 bytes', () => {
    expect(() => encodeSwap(1n, '0x1234', 1n)).toThrow(RangeError)
  })
})

describe('quoteUsdcOut', () => {
  it('asks the router through the Mirror Node and takes the last amount', async () => {
    let body = ''
    const fetch = fetchAnswering((_, init) => {
      body = String(init?.body)
      return json({ result: AMOUNTS_VECTOR })
    })
    expect(await quoteUsdcOut(100_000_000n, { fetch })).toBe(45_951n)
    expect(JSON.parse(body)).toMatchObject({ data: OUT_VECTOR, to: evmAddressOf('0.0.19264') })
  })

  it('fails with swap_quote_failed when the router reverts', async () => {
    const fetch = fetchAnswering(() =>
      json({ _status: { messages: [{ message: 'CONTRACT_REVERT_EXECUTED' }] } }, 400),
    )
    await expect(quoteUsdcOut(100_000_000n, { fetch })).rejects.toMatchObject({
      reason: 'swap_quote_failed',
    })
  })
})

describe('lookupSwap', () => {
  it('reads the USDC credit from the child records', async () => {
    const fetch = fetchAnswering(() =>
      json({
        transactions: [
          {
            transaction_id: TX,
            nonce: 0,
            scheduled: false,
            result: 'SUCCESS',
            token_transfers: [],
          },
          {
            transaction_id: TX,
            nonce: 1,
            scheduled: false,
            result: 'SUCCESS',
            token_transfers: [
              { token_id: config.usdc.tokenId, account: '0.0.11735415', amount: -45_951 },
              { token_id: config.usdc.tokenId, account: DONOR, amount: 45_951 },
            ],
          },
          {
            transaction_id: TX,
            nonce: 2,
            scheduled: false,
            result: 'REVERTED_SUCCESS',
            token_transfers: [{ token_id: config.usdc.tokenId, account: DONOR, amount: 999 }],
          },
        ],
      }),
    )
    expect(await lookupSwap(TX, DONOR, MIN_OUT, { fetch })).toEqual({
      found: true,
      result: 'SUCCESS',
      usdcOut: 45_951n,
    })
  })

  it('reports a refused swap with nothing received', async () => {
    const fetch = fetchAnswering(() =>
      json({
        transactions: [
          { transaction_id: TX, nonce: 0, scheduled: false, result: 'CONTRACT_REVERT_EXECUTED' },
        ],
      }),
    )
    expect(await lookupSwap(TX, DONOR, MIN_OUT, { fetch })).toEqual({
      found: true,
      result: 'CONTRACT_REVERT_EXECUTED',
      usdcOut: 0n,
    })
  })

  it('reports a swap the Mirror Node does not show yet', async () => {
    expect(
      await lookupSwap(TX, DONOR, MIN_OUT, { fetch: fetchAnswering(() => notFound()) }),
    ).toEqual({
      found: false,
    })
  })
})

describe('lookupSwap refuses an answer it cannot trust', () => {
  const parent = {
    transaction_id: TX,
    nonce: 0,
    scheduled: false,
    result: 'SUCCESS',
    token_transfers: [],
  }
  function child(amount: number, account = DONOR) {
    return {
      transaction_id: TX,
      nonce: 1,
      scheduled: false,
      result: 'SUCCESS',
      token_transfers: [{ token_id: config.usdc.tokenId, account, amount }],
    }
  }
  const answers: [string, unknown, number][] = [
    [
      'a success with no USDC credit to the donor',
      { transactions: [parent, child(45_951, '0.0.1')] },
      200,
    ],
    [
      'a success with a credit below the minimum output',
      { transactions: [parent, child(45_720)] },
      200,
    ],
    [
      'a success whose credit amount is not a number',
      { transactions: [parent, child(Number.NaN)] },
      200,
    ],
    ['a 404 without the Mirror Node not-found body', { error: 'gone' }, 404],
    ['only a child record, no parent', { transactions: [child(45_951)] }, 200],
    [
      'only a scheduled parent',
      { transactions: [{ ...parent, scheduled: true }, child(45_951)] },
      200,
    ],
  ]

  it.each(answers)('treats %s as mirror_error', async (_, body, status) => {
    const fetch = fetchAnswering(() => json(body, status))
    await expect(lookupSwap(TX, DONOR, MIN_OUT, { fetch })).rejects.toMatchObject({
      reason: 'mirror_error',
    })
  })

  it('accepts a credit of exactly the minimum output', async () => {
    const fetch = fetchAnswering(() => json({ transactions: [parent, child(45_721)] }))
    expect(await lookupSwap(TX, DONOR, MIN_OUT, { fetch })).toEqual({
      found: true,
      result: 'SUCCESS',
      usdcOut: 45_721n,
    })
  })
})

describe('ledgerSwappedSince', () => {
  it('adds the HBAR of successful swaps only, across pages', async () => {
    const swap = '0x7ff36ab5aa'
    const first = {
      results: [
        { amount: 100_000_000, error_message: null, function_parameters: swap },
        { amount: 100_000_000, error_message: '0x08c379a0', function_parameters: swap },
      ],
      links: { next: '/api/v1/contracts/0.0.19264/results?page=2' },
    }
    const second = {
      results: [
        { amount: 50_000_000, error_message: null, function_parameters: swap },
        { amount: 0, error_message: null, function_parameters: '0xd06ca61f' },
      ],
      links: { next: null },
    }
    const fetch = fetchAnswering((url) => json(url.includes('page=2') ? second : first))
    expect(await ledgerSwappedSince(DONOR, 1_796_000_000, { fetch })).toBe(150_000_000n)
  })

  it.each([
    ['a row that is not an object', 'not a row'],
    [
      'a swap row whose amount is not a whole number',
      { amount: '1.5', error_message: null, function_parameters: '0x7ff36ab5aa' },
    ],
    ['a row without function parameters', { amount: 100_000_000, error_message: null }],
    [
      'a row whose error message is not text',
      { amount: 100_000_000, error_message: 7, function_parameters: '0x7ff36ab5aa' },
    ],
  ])('fails with mirror_error on %s', async (_, row) => {
    const fetch = fetchAnswering(() => json({ results: [row], links: { next: null } }))
    await expect(ledgerSwappedSince(DONOR, 1_796_000_000, { fetch })).rejects.toMatchObject({
      reason: 'mirror_error',
    })
  })
})
