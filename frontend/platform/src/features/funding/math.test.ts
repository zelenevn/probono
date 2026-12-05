import { describe, expect, it } from 'vitest'
import {
  contributionAmount,
  decodeQuote,
  deviationBps,
  encodeQuote,
  encodeSwap,
  evmAddressOf,
  minOutOf,
  parseAmount,
  readiness,
  referenceOut,
  swapVerdict,
} from './math'

const route = { whbar: '0.0.15058', usdc: '0.0.429274' }
// ADR 0004: 140 486 cents per 30 000 HBAR → 46 828 micro-USDC per HBAR.
const rate = { cent: 140_486, hbar: 30_000 }
const HBAR = 100_000_000n

describe('amounts', () => {
  it('parses decimal USDC into base units without floating point', () => {
    expect(parseAmount('0.25', 6, 'USDC')).toEqual({ ok: true, value: 250_000n })
    expect(parseAmount('.5', 6, 'USDC')).toEqual({ ok: true, value: 500_000n })
    expect(parseAmount('1.0000001', 6, 'USDC').ok).toBe(false)
    expect(parseAmount('0', 6, 'USDC').ok).toBe(false)
    expect(parseAmount('1e3', 6, 'USDC').ok).toBe(false)
  })

  it('caps a contribution at the missing part of the budget', () => {
    expect(contributionAmount('1', 1_000_000n, 6)).toEqual({ ok: true, value: 1_000_000n })
    expect(contributionAmount('1.000001', 1_000_000n, 6).ok).toBe(false)
  })
})

describe('readiness', () => {
  it('needs USDC association, the amount, and HBAR for fees', () => {
    expect(readiness({ tinybar: HBAR, usdc: null }, 1n, false)).toMatchObject({
      ok: false,
      reason: 'not-associated',
    })
    expect(readiness({ tinybar: HBAR, usdc: 5n }, 6n, false)).toMatchObject({
      ok: false,
      reason: 'short-usdc',
    })
    expect(readiness({ tinybar: HBAR, usdc: 6n }, 6n, false)).toMatchObject({ ok: true })
  })

  it('asks for about 1.2 HBAR more when the transfer opens the grant account', () => {
    expect(readiness({ tinybar: HBAR, usdc: 6n }, 6n, true)).toMatchObject({
      ok: false,
      reason: 'short-hbar',
      feeTinybar: 125_000_000n,
    })
  })
})

describe('swap', () => {
  it('uses long-zero EVM addresses for entity IDs', () => {
    expect(evmAddressOf('0.0.15058')).toBe('0x0000000000000000000000000000000000003ad2')
  })

  it('encodes the same call data as the donor agent', () => {
    // agents/tools/src/saucerswap.ts selectors: getAmountsOut d06ca61f, swapExactETHForTokens 7ff36ab5.
    expect(encodeQuote(HBAR, route).slice(0, 10)).toBe('0xd06ca61f')
    const swap = encodeSwap(45_000n, route, evmAddressOf('0.0.4823001'), 1_800_000_000n)
    expect(swap.slice(0, 10)).toBe('0x7ff36ab5')
    // minOut, path offset 128, recipient, deadline, then the two-address path.
    expect(swap.slice(10 + 64, 10 + 128)).toBe((128).toString(16).padStart(64, '0'))
  })

  it('decodes a router answer and checks it quotes the amount asked', () => {
    const answer =
      `0x${[32n, 2n, HBAR, 46_379n].map((v) => v.toString(16).padStart(64, '0')).join('')}` as const
    expect(decodeQuote(answer, HBAR)).toBe(46_379n)
    expect(() => decodeQuote(answer, 2n * HBAR)).toThrow()
  })

  it('compares the pool with Hedera’s rate like the treasury policy', () => {
    expect(referenceOut(HBAR, rate)).toBe(46_828n)
    expect(deviationBps(HBAR, 46_379n, rate)).toBe(95n)
    expect(minOutOf(46_379n)).toBe(45_915n)
  })

  it('refuses a quote more than 8% from the reference, and without USDC association', () => {
    const wallet = { tinybar: 10n * HBAR, usdc: 0n }
    expect(swapVerdict({ tinybarIn: HBAR, quote: 46_379n, rate, wallet })).toEqual({
      ok: true,
      minOut: 45_915n,
      deviation: 95n,
    })
    expect(swapVerdict({ tinybarIn: HBAR, quote: 40_000n, rate, wallet }).ok).toBe(false)
    expect(
      swapVerdict({ tinybarIn: HBAR, quote: 46_379n, rate, wallet: { ...wallet, usdc: null } }).ok,
    ).toBe(false)
    expect(swapVerdict({ tinybarIn: 10n * HBAR, quote: 463_790n, rate, wallet }).ok).toBe(false)
  })
})
