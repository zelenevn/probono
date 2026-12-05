import { readdir, readFile, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { SignerAnswerError, ToolsError } from '@probono/tools'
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
  const lines: string[] = []
  let now = Date.parse('2026-12-05T18:00:00.000Z')
  let mirrorDown = false
  const grants = createGrantDesk({
    index,
    signer,
    signerGrants: signer.grants,
    resolve: names,
    keysDir: join(scratch.dir, 'grant-keys'),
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
    dir: scratch.dir,
    keysDir: join(scratch.dir, 'grant-keys'),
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

  it('saves a pending record and the grant key before it calls the signer', async () => {
    const { grants, signer, dir, keysDir } = await desk()
    const original = signer.openGrant.bind(signer)
    let seen: { pending: unknown[]; keyMode: number } | undefined
    signer.openGrant = async (labGrantKey, labAccountId) => {
      const stored = JSON.parse(await readFile(join(dir, 'grants.json'), 'utf8'))
      const keyMode = (await stat(join(keysDir, `pending-${labGrantKey}.json`))).mode & 0o777
      seen = { pending: stored.pending, keyMode }
      return original(labGrantKey, labAccountId)
    }
    const opened = await grants.open(LAB_ACCOUNT, { labName: LAB_NAME })
    expect(seen?.pending).toHaveLength(1)
    expect(seen?.keyMode).toBe(0o600)
    expect(JSON.stringify(seen?.pending)).not.toContain('privateKey')
    expect(await readdir(keysDir)).toEqual([`${opened.grantId}.json`])
    const stored = JSON.parse(await readFile(join(dir, 'grants.json'), 'utf8'))
    expect(stored.pending).toEqual([])
  })

  it('settles a grant whose signer call had an unknown outcome against the signer’s grants', async () => {
    const { grants, signer, keysDir } = await desk()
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
    expect(await readdir(keysDir)).toEqual(['grant-0000000000000001.json'])
    expect((await stat(join(keysDir, 'grant-0000000000000001.json'))).mode & 0o777).toBe(0o600)
    expect(grants.ownGrant(LAB_ACCOUNT, 'grant-0000000000000001').grantId).toBe(
      'grant-0000000000000001',
    )
  })

  it('counts and shows a pending grant, and gives it up after ten minutes but keeps its key', async () => {
    const { grants, signer, keysDir, advance } = await desk()
    const original = signer.openGrant.bind(signer)
    signer.openGrant = async () => {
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
      '409 too_many_open_grants',
    )
    advance(11 * 60_000)
    const listed = (await grants.list(LAB_ACCOUNT)).grants
    expect(listed.map((grant) => grant.status)).toEqual(['open', 'open'])
    expect((await readdir(keysDir)).filter((name) => name.startsWith('pending-'))).toHaveLength(1)
  })

  it('drops the pending record and its key when the signer refuses outright', async () => {
    const { grants, signer, keysDir } = await desk()
    signer.openGrant = async () => {
      throw new SignerAnswerError(409, 'POST /grants answered 409 too_many_open_grants: 3 open')
    }
    expect(await refusal(grants.open(LAB_ACCOUNT, { labName: LAB_NAME }))).toBe(
      'tools signer_error',
    )
    expect((await grants.list(LAB_ACCOUNT)).grants).toEqual([])
    expect(await readdir(keysDir)).toEqual([])
  })

  it('keeps a grant pending when the Mirror Node check fails after the account exists', async () => {
    const { grants, keysDir, setMirrorDown, lines } = await desk()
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
    expect(await readdir(keysDir)).toEqual(['grant-0000000000000001.json'])
  })
})
