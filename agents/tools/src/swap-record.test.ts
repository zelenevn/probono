import { mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { beforeEach, describe, expect, it } from 'vitest'
import { ToolsError } from './errors.ts'
import { markPublished, readSwaps, recordSwap, settleSwap, withSwapsLock } from './swap-record.ts'

const swap = {
  decisionId: 'swap-0123456789abcdef',
  transactionId: '0.0.8008-1796375003-000000004',
  hbarIn: 200_000_000n,
  minOut: 89_100n,
  lapsesAt: 1_796_375_124,
}

let path: string

beforeEach(async () => {
  path = join(await mkdtemp(join(tmpdir(), 'probono-swap-record-')), 'swaps.json')
})

function stored(entry: Record<string, unknown>) {
  return JSON.stringify({
    version: 1,
    swaps: [
      {
        decisionId: swap.decisionId,
        transactionId: swap.transactionId,
        hbarIn: '200000000',
        minOut: '89100',
        lapsesAt: swap.lapsesAt,
        status: 'pending',
        usdcOut: null,
        published: false,
        at: '2026-12-05T00:00:00.000Z',
        ...entry,
      },
    ],
  })
}

async function reason(run: Promise<unknown>): Promise<string> {
  const error = await run.then(
    () => undefined,
    (caught: unknown) => caught,
  )
  if (!(error instanceof ToolsError)) throw new Error(`expected a ToolsError, got ${String(error)}`)
  return error.reason
}

describe('the swap record', () => {
  it('reads nothing from a missing file', async () => {
    expect(await readSwaps(path)).toEqual([])
  })

  it('records a pending swap and settles it as confirmed with the amount', async () => {
    await recordSwap(path, swap)
    expect(await readSwaps(path)).toMatchObject([
      { status: 'pending', usdcOut: null, published: false },
    ])
    await settleSwap(path, swap.transactionId, { status: 'confirmed', usdcOut: 89_500n })
    await markPublished(path, swap.transactionId)
    expect(await readSwaps(path)).toMatchObject([
      { status: 'confirmed', usdcOut: 89_500n, published: true },
    ])
  })

  it.each([
    ['text that is not JSON', 'not json'],
    ['another version', JSON.stringify({ version: 2, swaps: [] })],
    ['an amount that is not a whole number', stored({ hbarIn: '1.5' })],
    ['an unknown status', stored({ status: 'lost' })],
    ['a confirmed swap without its amount', stored({ status: 'confirmed', usdcOut: null })],
    ['a pending swap with an amount', stored({ status: 'pending', usdcOut: '89500' })],
    ['a failed swap with an amount', stored({ status: 'failed', usdcOut: '89500' })],
    ['a lapse time that is not a whole number', stored({ lapsesAt: 1.5 })],
  ])('refuses to read %s', async (_, text) => {
    await writeFile(path, text)
    expect(await reason(readSwaps(path))).toBe('config_invalid')
  })

  it('refuses a second entry for the same decision or the same transaction', async () => {
    await recordSwap(path, swap)
    const sameDecision = { ...swap, transactionId: '0.0.8008-1-000000001' }
    const sameTransaction = { ...swap, decisionId: 'swap-ffffffffffffffff' }
    expect(await reason(recordSwap(path, sameDecision))).toBe('record_failed')
    expect(await reason(recordSwap(path, sameTransaction))).toBe('record_failed')
  })

  it('changes only a pending swap', async () => {
    await recordSwap(path, swap)
    await settleSwap(path, swap.transactionId, { status: 'failed' })
    const again = settleSwap(path, swap.transactionId, { status: 'confirmed', usdcOut: 1n })
    expect(await reason(again)).toBe('record_failed')
  })

  it('refuses with swaps_locked while another run holds the lock', async () => {
    await writeFile(`${path}.lock`, '1\n')
    const noWait = { attempts: 1, sleep: async () => undefined }
    expect(await reason(withSwapsLock(path, async () => 'ran', noWait))).toBe('swaps_locked')
  })
})
