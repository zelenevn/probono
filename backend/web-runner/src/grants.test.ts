import { stat } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  fakeNames,
  fakeSigner,
  grantView,
  LAB_ACCOUNT,
  LAB_NAME,
  OTHER_ACCOUNT,
  POLICY_KEY_HEX,
  scratchDir,
} from '../test/support/fakes.ts'
import { HttpError } from './errors.ts'
import { GrantIndex } from './grant-index.ts'
import { createGrantDesk, MAX_OPEN_GRANTS_HERE } from './grants.ts'

let remove: (() => Promise<void>) | undefined

afterEach(async () => {
  await remove?.()
  remove = undefined
})

async function desk(names = fakeNames({ [LAB_NAME]: { account: LAB_ACCOUNT, status: 'active' } })) {
  const scratch = await scratchDir()
  remove = scratch.remove
  const signer = fakeSigner()
  const index = await GrantIndex.open(join(scratch.dir, 'grants.json'))
  const grants = createGrantDesk({
    index,
    signer,
    resolve: names,
    keysDir: join(scratch.dir, 'grant-keys'),
    policyKeyHex: POLICY_KEY_HEX,
    mirror: { fetch: signer.mirrorFetch },
    now: () => Date.parse('2026-12-05T18:00:00.000Z'),
  })
  return { grants, signer, index, dir: scratch.dir }
}

async function refusal(promise: Promise<unknown>): Promise<string> {
  try {
    await promise
  } catch (error) {
    if (error instanceof HttpError) return `${error.status} ${error.code}`
    throw error
  }
  return 'accepted'
}

describe('grant desk', () => {
  it('opens a grant for the session account with a key it keeps in a 0600 file', async () => {
    const { grants, signer, index, dir } = await desk()
    const opened = await grants.open(LAB_ACCOUNT, { labName: LAB_NAME })
    expect(opened).toEqual({
      grantId: 'grant-0000000000000001',
      accountId: '0.0.9001',
      transactionId: '0.0.2-1796388464-000000001',
    })
    expect(signer.opened).toEqual([
      { labGrantKey: expect.stringMatching(/^[0-9a-f]{64}$/), labAccountId: LAB_ACCOUNT },
    ])
    const keyFile = join(dir, 'grant-keys', `${opened.grantId}.json`)
    expect((await stat(keyFile)).mode & 0o777).toBe(0o600)
    expect(index.find(opened.grantId)).toEqual({
      ...opened,
      labAccountId: LAB_ACCOUNT,
      labName: LAB_NAME,
      openedAt: '2026-12-05T18:00:00.000Z',
    })
  })

  it('refuses a name outside labs, one that does not resolve, resolves elsewhere or is delisted', async () => {
    const names = fakeNames({
      [LAB_NAME]: { account: OTHER_ACCOUNT, status: 'active' },
      'gone.labs.probono.eth': { account: LAB_ACCOUNT, status: 'delisted' },
    })
    const { grants, signer } = await desk(names)
    expect(await refusal(grants.open(LAB_ACCOUNT, { labName: 'gw.providers.probono.eth' }))).toBe(
      '400 name_not_a_lab',
    )
    expect(await refusal(grants.open(LAB_ACCOUNT, { labName: 'nobody.labs.probono.eth' }))).toBe(
      '404 name_unresolved',
    )
    expect(await refusal(grants.open(LAB_ACCOUNT, { labName: LAB_NAME }))).toBe(
      '403 name_not_yours',
    )
    expect(await refusal(grants.open(LAB_ACCOUNT, { labName: 'gone.labs.probono.eth' }))).toBe(
      '403 lab_delisted',
    )
    expect(signer.opened).toEqual([])
  })

  it('refuses a malformed body', async () => {
    const { grants } = await desk()
    for (const body of [
      null,
      {},
      { labName: 3 },
      { labName: LAB_NAME, labAccountId: OTHER_ACCOUNT },
    ]) {
      expect(await refusal(grants.open(LAB_ACCOUNT, body))).toBe('400 payload_invalid')
    }
  })

  it(`allows ${MAX_OPEN_GRANTS_HERE} open grants per account and counts closed ones out`, async () => {
    const { grants, signer } = await desk()
    const opened = await Promise.all(
      Array.from({ length: MAX_OPEN_GRANTS_HERE }, () =>
        grants.open(LAB_ACCOUNT, { labName: LAB_NAME }),
      ),
    )
    expect(opened).toHaveLength(3)
    expect(await refusal(grants.open(LAB_ACCOUNT, { labName: LAB_NAME }))).toBe(
      '409 too_many_open_grants',
    )
    const first = opened[0]?.grantId ?? ''
    signer.views.set(first, grantView(first, { state: 'closed' }))
    expect((await grants.open(LAB_ACCOUNT, { labName: LAB_NAME })).grantId).toBe(
      'grant-0000000000000004',
    )
  })

  it('lists only the account’s own grants with the signer’s state', async () => {
    const { grants, signer } = await desk()
    const opened = await grants.open(LAB_ACCOUNT, { labName: LAB_NAME })
    signer.views.set(
      opened.grantId,
      grantView(opened.grantId, {
        account: opened.accountId,
        state: 'open',
        accepted: 500n,
        terms: { budget: 1_000n, fundBy: 1_796_400_000, spendBy: 1_796_500_000 },
      }),
    )
    expect(await grants.list(OTHER_ACCOUNT)).toEqual({ grants: [] })
    expect(await grants.list(LAB_ACCOUNT)).toEqual({
      grants: [
        {
          grantId: opened.grantId,
          accountId: opened.accountId,
          labName: LAB_NAME,
          transactionId: opened.transactionId,
          openedAt: '2026-12-05T18:00:00.000Z',
          signer: {
            state: 'open',
            budget: '1000',
            accepted: '500',
            spent: '0',
            fundBy: 1_796_400_000,
            spendBy: 1_796_500_000,
          },
        },
      ],
    })
  })

  it('gives a grant to its own account only', async () => {
    const { grants } = await desk()
    const opened = await grants.open(LAB_ACCOUNT, { labName: LAB_NAME })
    expect(grants.ownGrant(LAB_ACCOUNT, opened.grantId).grantId).toBe(opened.grantId)
    expect(() => grants.ownGrant(OTHER_ACCOUNT, opened.grantId)).toThrow(HttpError)
    try {
      grants.ownGrant(OTHER_ACCOUNT, opened.grantId)
    } catch (error) {
      expect((error as HttpError).code).toBe('not_your_grant')
    }
    try {
      grants.ownGrant(LAB_ACCOUNT, 'grant-ffffffffffffffff')
    } catch (error) {
      expect((error as HttpError).code).toBe('unknown_grant')
    }
  })
})
