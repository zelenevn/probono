import { SignerAnswerError, ToolsError } from '@probono/tools'
import { describe, expect, it } from 'vitest'
import {
  fakeNames,
  fakeSigner,
  grantView,
  LAB_ACCOUNT,
  LAB_NAME,
  OTHER_ACCOUNT,
  POLICY_KEY_HEX,
} from '../test/support/fakes.ts'
import { memoryGrantIndex } from '../test/support/memory-stores.ts'
import { HttpError } from './errors.ts'
import { createGrantDesk, MAX_OPEN_GRANTS_HERE } from './grants.ts'

async function desk(names = fakeNames({ [LAB_NAME]: { account: LAB_ACCOUNT, status: 'active' } })) {
  const signer = fakeSigner()
  const index = memoryGrantIndex()
  const lines: string[] = []
  let now = Date.parse('2026-12-05T18:00:00.000Z')
  let mirrorDown = false
  const grants = createGrantDesk({
    index,
    signer,
    signerGrants: signer.grants,
    resolve: names,
    policyKeyHex: POLICY_KEY_HEX,
    mirror: {
      fetch: async (input, init) =>
        mirrorDown ? new Response('down', { status: 503 }) : signer.mirrorFetch(input, init),
      sleep: async () => undefined,
    },
    now: () => now,
    logError: (line) => lines.push(line),
  })
  return {
    grants,
    signer,
    index,
    lines,
    advance: (ms: number) => {
      now += ms
    },
    setMirrorDown: (down: boolean) => {
      mirrorDown = down
    },
  }
}

async function refusal(promise: Promise<unknown>): Promise<string> {
  try {
    await promise
  } catch (error) {
    if (error instanceof HttpError) return `${error.status} ${error.code}`
    if (error instanceof ToolsError) return `tools ${error.reason}`
    throw error
  }
  return 'accepted'
}

describe('grant desk', () => {
  it('opens a grant for the session account with a key it keeps under the grant', async () => {
    const { grants, signer, index } = await desk()
    const opened = await grants.open(LAB_ACCOUNT, { labName: LAB_NAME })
    expect(opened).toEqual({
      grantId: 'grant-0000000000000001',
      accountId: '0.0.9001',
      transactionId: '0.0.2-1796388464-000000001',
    })
    expect(signer.opened).toEqual([
      { labGrantKey: expect.stringMatching(/^[0-9a-f]{64}$/), labAccountId: LAB_ACCOUNT },
    ])
    const key = await index.loadKey(opened.grantId)
    expect(key.privateKey.publicKey.toStringRaw()).toBe(signer.opened[0]?.labGrantKey)
    expect([key.accountId, key.labAccountId]).toEqual([opened.accountId, LAB_ACCOUNT])
    expect(await index.find(opened.grantId)).toEqual({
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
      '429 too_many_open_grants',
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
          status: 'open',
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
    expect((await grants.ownGrant(LAB_ACCOUNT, opened.grantId)).grantId).toBe(opened.grantId)
    expect(await refusal(grants.ownGrant(OTHER_ACCOUNT, opened.grantId))).toBe('403 not_your_grant')
    expect(await refusal(grants.ownGrant(LAB_ACCOUNT, 'grant-ffffffffffffffff'))).toBe(
      '404 unknown_grant',
    )
  })

  it('saves a pending record and the grant key before it calls the signer', async () => {
    const { grants, signer, index } = await desk()
    const original = signer.openGrant.bind(signer)
    let seen: { pending: unknown[]; keyKept: boolean } | undefined
    signer.openGrant = async (labGrantKey, labAccountId) => {
      seen = { pending: [...index.pending], keyKept: index.keys.has(labGrantKey) }
      return original(labGrantKey, labAccountId)
    }
    const opened = await grants.open(LAB_ACCOUNT, { labName: LAB_NAME })
    expect(seen?.pending).toHaveLength(1)
    expect(seen?.keyKept).toBe(true)
    expect(JSON.stringify(seen?.pending)).not.toContain('privateKey')
    expect([...index.keys.keys()]).toEqual([signer.opened[0]?.labGrantKey])
    expect((await index.loadKey(opened.grantId)).grantId).toBe(opened.grantId)
    expect(index.pending).toEqual([])
  })

  it('settles a grant whose signer call had an unknown outcome against the signer’s grants', async () => {
    const { grants, signer, index } = await desk()
    const original = signer.openGrant.bind(signer)
    signer.openGrant = async (labGrantKey, labAccountId) => {
      await original(labGrantKey, labAccountId)
      throw new ToolsError('signer_unreachable', 'POST /grants: request timed out')
    }
    expect(await refusal(grants.open(LAB_ACCOUNT, { labName: LAB_NAME }))).toBe(
      'tools signer_unreachable',
    )
    signer.openGrant = original
    const [settled] = (await grants.list(LAB_ACCOUNT)).grants
    expect(settled).toMatchObject({
      grantId: 'grant-0000000000000001',
      accountId: '0.0.9001',
      status: 'open',
      transactionId: null,
    })
    const key = await index.loadKey('grant-0000000000000001')
    expect(key.privateKey.publicKey.toStringRaw()).toBe(signer.opened[0]?.labGrantKey)
    expect((await grants.ownGrant(LAB_ACCOUNT, 'grant-0000000000000001')).grantId).toBe(
      'grant-0000000000000001',
    )
  })

  it('counts and shows a pending grant, and gives it up after ten minutes but keeps its key', async () => {
    const { grants, signer, index, advance } = await desk()
    let lost = ''
    const original = signer.openGrant.bind(signer)
    signer.openGrant = async (labGrantKey) => {
      lost = labGrantKey
      throw new ToolsError('signer_unreachable', 'POST /grants: connection reset')
    }
    await refusal(grants.open(LAB_ACCOUNT, { labName: LAB_NAME }))
    signer.openGrant = original
    expect((await grants.list(LAB_ACCOUNT)).grants).toEqual([
      {
        grantId: null,
        accountId: null,
        labName: LAB_NAME,
        transactionId: null,
        openedAt: '2026-12-05T18:00:00.000Z',
        status: 'pending',
        signer: null,
      },
    ])
    await grants.open(LAB_ACCOUNT, { labName: LAB_NAME })
    await grants.open(LAB_ACCOUNT, { labName: LAB_NAME })
    expect(await refusal(grants.open(LAB_ACCOUNT, { labName: LAB_NAME }))).toBe(
      '429 too_many_open_grants',
    )
    advance(11 * 60_000)
    const listed = (await grants.list(LAB_ACCOUNT)).grants
    expect(listed.map((grant) => grant.status)).toEqual(['open', 'open'])
    expect(index.pending).toEqual([])
    expect(index.keys.has(lost)).toBe(true)
    expect(index.keys.size).toBe(3)
  })

  it('drops the pending record and its key when the signer refuses outright', async () => {
    const { grants, signer, index } = await desk()
    signer.openGrant = async () => {
      throw new SignerAnswerError(409, 'POST /grants answered 409 too_many_open_grants: 3 open')
    }
    expect(await refusal(grants.open(LAB_ACCOUNT, { labName: LAB_NAME }))).toBe(
      'tools signer_error',
    )
    expect((await grants.list(LAB_ACCOUNT)).grants).toEqual([])
    expect(index.keys.size).toBe(0)
  })

  it('keeps a grant pending when the Mirror Node check fails after the account exists', async () => {
    const { grants, index, setMirrorDown, lines } = await desk()
    setMirrorDown(true)
    expect(await refusal(grants.open(LAB_ACCOUNT, { labName: LAB_NAME }))).toBe(
      'tools mirror_error',
    )
    const [pending] = (await grants.list(LAB_ACCOUNT)).grants
    expect(pending).toMatchObject({ grantId: 'grant-0000000000000001', status: 'pending' })
    expect(lines.join('\n')).toContain('grant-0000000000000001')
    expect(lines.join('\n')).not.toMatch(/302e0201|privateKey/)
    setMirrorDown(false)
    const [open] = (await grants.list(LAB_ACCOUNT)).grants
    expect(open).toMatchObject({ grantId: 'grant-0000000000000001', status: 'open' })
    expect((await index.loadKey('grant-0000000000000001')).grantId).toBe('grant-0000000000000001')
  })

  it('keeps nothing and calls no signer when the pending record cannot be saved', async () => {
    const { grants, signer, index } = await desk()
    index.failNextWrite = new Error('database down')
    await expect(grants.open(LAB_ACCOUNT, { labName: LAB_NAME })).rejects.toThrow('database down')
    expect(signer.opened).toEqual([])
    expect([index.pending, index.keys.size]).toEqual([[], 0])
  })

  it('keeps a pending record past ten minutes while a grant at the signer could not be read', async () => {
    const { grants, signer, index, advance, setMirrorDown, lines } = await desk()
    const original = signer.openGrant.bind(signer)
    signer.openGrant = async (labGrantKey, labAccountId) => {
      await original(labGrantKey, labAccountId)
      throw new ToolsError('signer_unreachable', 'POST /grants: request timed out')
    }
    setMirrorDown(true)
    await refusal(grants.open(LAB_ACCOUNT, { labName: LAB_NAME }))
    advance(11 * 60_000)
    expect((await grants.list(LAB_ACCOUNT)).grants.map((grant) => grant.status)).toEqual([
      'pending',
    ])
    expect(index.pending).toHaveLength(1)
    expect(lines.join('\n')).toContain('kept')
    setMirrorDown(false)
    expect((await grants.list(LAB_ACCOUNT)).grants.map((grant) => grant.status)).toEqual(['open'])
  })
})
