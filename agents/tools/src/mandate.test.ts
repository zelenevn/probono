import { mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { beforeEach, describe, expect, it } from 'vitest'
import {
  givenSoFar,
  markDonation,
  readDonations,
  recordDonation,
  withDonationsLock,
} from './donations.ts'
import { ToolsError } from './errors.ts'
import { loadMandate, mandateRoom, parseMandate } from './mandate.ts'

let dir: string

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'probono-donor-'))
})

const mandate = { maxPerGrant: 50_000n, maxSharePercent: 50, totalBudget: 120_000n }

function reasonOf(run: () => unknown): string {
  try {
    run()
  } catch (error) {
    if (error instanceof ToolsError) return error.reason
    throw error
  }
  throw new Error('expected a ToolsError')
}

describe('parseMandate', () => {
  it('reads USDC amounts and a whole percentage', () => {
    expect(
      parseMandate({ maxPerGrantUsdc: '0.05', maxSharePercent: 50, totalBudgetUsdc: '0.12' }),
    ).toEqual(mandate)
  })

  it.each([
    ['a missing field', { maxPerGrantUsdc: '0.05', maxSharePercent: 50 }],
    ['an amount as a number', { maxPerGrantUsdc: 0.05, maxSharePercent: 50, totalBudgetUsdc: '1' }],
    ['a share above 100', { maxPerGrantUsdc: '1', maxSharePercent: 101, totalBudgetUsdc: '1' }],
    ['a share of 0', { maxPerGrantUsdc: '1', maxSharePercent: 0, totalBudgetUsdc: '1' }],
    ['a fractional share', { maxPerGrantUsdc: '1', maxSharePercent: 2.5, totalBudgetUsdc: '1' }],
    [
      'an unknown field',
      { maxPerGrantUsdc: '1', maxSharePercent: 5, totalBudgetUsdc: '1', extra: 1 },
    ],
  ])('refuses %s as config_invalid', (_name, value) => {
    expect(reasonOf(() => parseMandate(value))).toBe('config_invalid')
  })

  it('loads the mandate from a file and refuses a missing one', async () => {
    const path = join(dir, 'mandate.json')
    await writeFile(
      path,
      JSON.stringify({ maxPerGrantUsdc: '0.05', maxSharePercent: 50, totalBudgetUsdc: '0.12' }),
    )
    expect(await loadMandate(path)).toEqual(mandate)
    await expect(loadMandate(join(dir, 'missing.json'))).rejects.toMatchObject({
      reason: 'config_invalid',
    })
  })
})

describe('mandateRoom', () => {
  it('allows the smallest of the three limits', () => {
    expect(mandateRoom(mandate, 200_000n, { total: 0n, toGrant: 0n })).toMatchObject({
      allowed: 50_000n,
      binding: 'maxPerGrant',
    })
    expect(mandateRoom(mandate, 60_000n, { total: 0n, toGrant: 0n })).toMatchObject({
      allowed: 30_000n,
      binding: 'maxSharePercent',
    })
    expect(mandateRoom(mandate, 200_000n, { total: 100_000n, toGrant: 0n })).toMatchObject({
      allowed: 20_000n,
      binding: 'totalBudget',
    })
  })

  it('subtracts what was already given to this grant from the per-grant and share limits', () => {
    expect(mandateRoom(mandate, 200_000n, { total: 40_000n, toGrant: 40_000n })).toMatchObject({
      allowed: 10_000n,
      binding: 'maxPerGrant',
    })
  })

  it('never allows less than zero', () => {
    expect(mandateRoom(mandate, 200_000n, { total: 130_000n, toGrant: 0n }).allowed).toBe(0n)
  })
})

describe('the donation record', () => {
  it('starts empty when the file does not exist', async () => {
    expect(await readDonations(join(dir, 'none.json'))).toEqual([])
  })

  it('counts pending and confirmed gifts, not failed ones, across runs', async () => {
    const path = join(dir, 'nested', 'donations.json')
    const gift = (grantId: string, transactionId: string, amount: bigint) =>
      recordDonation(path, { grantId, account: '0.0.5005', transactionId, amount, lapsesAt: 1 })
    await gift('grant-a', '0.0.9-1-000000001', 10n)
    await gift('grant-b', '0.0.9-2-000000002', 20n)
    await gift('grant-a', '0.0.9-3-000000003', 40n)
    await markDonation(path, '0.0.9-1-000000001', 'confirmed')
    await markDonation(path, '0.0.9-3-000000003', 'failed')
    const donations = await readDonations(path)
    expect(givenSoFar(donations, 'grant-a')).toEqual({ total: 30n, toGrant: 10n })
    expect(JSON.parse(await readFile(path, 'utf8'))).toMatchObject({
      version: 1,
      donations: [
        { grantId: 'grant-a', account: '0.0.5005', amount: '10', status: 'confirmed', lapsesAt: 1 },
        { grantId: 'grant-b', amount: '20', status: 'pending' },
        { grantId: 'grant-a', amount: '40', status: 'failed' },
      ],
    })
  })

  it('refuses to change a gift that is no longer pending', async () => {
    const path = join(dir, 'donations.json')
    await recordDonation(path, {
      grantId: 'grant-a',
      account: '0.0.5005',
      transactionId: '0.0.9-1-000000001',
      amount: 10n,
      lapsesAt: 1,
    })
    await markDonation(path, '0.0.9-1-000000001', 'confirmed')
    await expect(markDonation(path, '0.0.9-1-000000001', 'failed')).rejects.toMatchObject({
      reason: 'record_failed',
    })
  })

  it('holds a lock file while it runs and refuses a second holder', async () => {
    const path = join(dir, 'donations.json')
    const inside = await withDonationsLock(path, async () => {
      const nested = await withDonationsLock(path, async () => 'no', { attempts: 1 }).catch(
        (error: unknown) => (error as { reason?: string }).reason,
      )
      return nested
    })
    expect(inside).toBe('donations_locked')
    expect(await withDonationsLock(path, async () => 'free again')).toBe('free again')
  })

  it('refuses a record it cannot read rather than treating it as empty', async () => {
    const path = join(dir, 'donations.json')
    await writeFile(path, '{')
    await expect(readDonations(path)).rejects.toMatchObject({ reason: 'config_invalid' })
  })
})
