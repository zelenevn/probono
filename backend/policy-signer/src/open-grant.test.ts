import { type Key, PrivateKey } from '@hiero-ledger/sdk'
import { checkGrantKey, MirrorNodeError } from '@probono/shared'
import { beforeEach, describe, expect, it } from 'vitest'
import { mirrorForm, tempRegistryPath } from '../test/support/fakes.ts'
import {
  type AccountCreation,
  type GrantOpenerDeps,
  grantOpener,
  OpenGrantError,
  parseLabGrantKey,
} from './open-grant.ts'
import { GrantRegistry } from './registry.ts'

const policy = PrivateKey.generateED25519().publicKey
const refund = PrivateKey.generateED25519().publicKey
const lab = PrivateKey.generateED25519().publicKey
const ecdsaLab = PrivateKey.generateECDSA().publicKey

let registry: GrantRegistry
let creations: AccountCreation[]
let nextAccount: number

beforeEach(() => {
  registry = GrantRegistry.open(tempRegistryPath('open'))
  creations = []
  nextAccount = 9_000
})

function deps(overrides: Partial<GrantOpenerDeps> = {}): GrantOpenerDeps {
  return {
    registry,
    policyKey: policy,
    refundKey: refund,
    maxOpenGrants: 3,
    maxOpenGrantsPerLab: 3,
    maxGrantsPerLabPerDay: 10,
    countCreatedToday: async (records) => records.length,
    countOpenGrants: async (records) => records.length,
    createAccount: async (creation) => {
      creations.push(creation)
      nextAccount += 1
      return {
        accountId: `0.0.${nextAccount}`,
        transactionId: `0.0.700-1796388464-00000000${creations.length}`,
      }
    },
    ...overrides,
  }
}

const body = { labGrantKey: lab.toStringRaw(), labAccountId: '0.0.600' }

describe('parseLabGrantKey', () => {
  it.each([
    ['raw ED25519 hex', lab.toStringRaw(), lab.toStringRaw()],
    ['raw ED25519 hex with 0x', `0x${lab.toStringRaw()}`, lab.toStringRaw()],
    ['DER ED25519', lab.toStringDer(), lab.toStringRaw()],
    ['compressed ECDSA hex', ecdsaLab.toStringRaw(), ecdsaLab.toStringRaw()],
    ['DER ECDSA', ecdsaLab.toStringDer(), ecdsaLab.toStringRaw()],
  ])('reads %s', (_name, text, raw) => {
    expect(parseLabGrantKey(text).toStringRaw()).toBe(raw)
  })

  it.each([
    ['not hex', 'xyz'],
    ['too short', 'abcd'],
    ['empty', ''],
    ['a number', 42],
  ])('refuses %s', (_name, value) => {
    expect(() => parseLabGrantKey(value)).toThrow(OpenGrantError)
  })
})

describe('grantOpener', () => {
  it('creates an account with the grant key, the memos and registers it', async () => {
    const opened = await grantOpener(deps())(body)
    expect(opened.grantId).toMatch(/^grant-[0-9a-f]{16}$/)
    expect(opened.accountId).toBe('0.0.9001')
    expect(opened.transactionId).toBe('0.0.700-1796388464-000000001')
    expect(opened.key.summary).toBe('policy AND (lab OR refund)')
    expect(creations).toHaveLength(1)
    const [creation] = creations
    expect(creation?.accountMemo).toBe(`probono:grant:${opened.grantId}`)
    expect(creation?.transactionMemo).toBe(`probono:grant:${opened.grantId} lab:0.0.600`)
    expect(checkGrantKey(mirrorForm(creation?.key as Key), policy.toStringRaw())).toMatchObject({
      ok: true,
      keys: { lab: { hex: lab.toStringRaw() }, refund: { hex: refund.toStringRaw() } },
    })
    expect(registry.list()).toEqual([
      {
        grantId: opened.grantId,
        accountId: '0.0.9001',
        labGrantKey: lab.toStringRaw(),
        labAccountId: '0.0.600',
      },
    ])
  })

  it.each([
    ['a body that is not an object', 'hello'],
    ['a missing lab key', { labAccountId: '0.0.600' }],
    ['a missing lab account', { labGrantKey: lab.toStringRaw() }],
    ['a lab account that is not an account ID', { ...body, labAccountId: '600' }],
    ['an unknown field', { ...body, budget: '100' }],
    ['the policy key as the lab key', { ...body, labGrantKey: policy.toStringRaw() }],
    ['the refund key as the lab key', { ...body, labGrantKey: refund.toStringRaw() }],
  ])('refuses %s without creating anything', async (_name, input) => {
    await expect(grantOpener(deps())(input)).rejects.toMatchObject({ reason: 'invalid_request' })
    expect(creations).toEqual([])
  })

  it('refuses once the configured number of grants are still open', async () => {
    const open = grantOpener(deps({ maxOpenGrants: 2 }))
    await open(body)
    await open(body)
    await expect(open(body)).rejects.toMatchObject({ reason: 'too_many_open_grants' })
    expect(creations).toHaveLength(2)
  })

  it('refuses a lab that already has the configured number of open grants', async () => {
    const open = grantOpener(deps({ maxOpenGrants: 10, maxOpenGrantsPerLab: 2 }))
    await open(body)
    await open(body)
    await expect(open(body)).rejects.toMatchObject({ reason: 'too_many_open_grants_for_lab' })
    await expect(open({ ...body, labAccountId: '0.0.601' })).resolves.toMatchObject({
      accountId: '0.0.9003',
    })
    expect(creations).toHaveLength(3)
  })

  it('refuses a lab that opened the configured number of grants in the last day', async () => {
    const open = grantOpener(
      deps({
        maxOpenGrantsPerLab: 10,
        maxGrantsPerLabPerDay: 2,
        countOpenGrants: async () => 0,
      }),
    )
    await open(body)
    await open(body)
    await expect(open(body)).rejects.toMatchObject({ reason: 'too_many_grants_for_lab_today' })
    await expect(open({ ...body, labAccountId: '0.0.601' })).resolves.toBeDefined()
    expect(creations).toHaveLength(3)
  })

  it('counts the day only over the asking lab’s grants', async () => {
    const counted: string[][] = []
    const open = grantOpener(
      deps({
        countCreatedToday: async (records) => {
          counted.push(records.map((record) => record.labAccountId))
          return 0
        },
      }),
    )
    await open({ ...body, labAccountId: '0.0.601' })
    await open(body)
    expect(counted.at(-1)).toEqual([])
  })

  it('counts only the open grants of the asking lab', async () => {
    const counted: string[][] = []
    const open = grantOpener(
      deps({
        maxOpenGrantsPerLab: 1,
        countOpenGrants: async (records) => {
          counted.push(records.map((record) => record.labAccountId))
          return records.length
        },
      }),
    )
    await open({ ...body, labAccountId: '0.0.601' })
    await open(body)
    expect(counted.slice(-2)).toEqual([['0.0.601'], []])
  })

  it('does not let concurrent requests slip past the limit', async () => {
    const open = grantOpener(deps({ maxOpenGrants: 1 }))
    const results = await Promise.allSettled([open(body), open(body), open(body)])
    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1)
    expect(creations).toHaveLength(1)
  })

  it('creates nothing when the open grants cannot be counted', async () => {
    const failing = deps({
      countOpenGrants: async () => {
        throw new MirrorNodeError('mirror down')
      },
    })
    await expect(grantOpener(failing)(body)).rejects.toBeInstanceOf(MirrorNodeError)
    expect(creations).toEqual([])
  })

  it('registers nothing when the account creation fails', async () => {
    const failing = deps({
      createAccount: async () => {
        throw new Error('INSUFFICIENT_PAYER_BALANCE')
      },
    })
    await expect(grantOpener(failing)(body)).rejects.toThrow(/INSUFFICIENT_PAYER_BALANCE/)
    expect(registry.list()).toEqual([])
  })

  it('logs the grant, account and transaction when registration fails after creation', async () => {
    await registry.add({
      grantId: 'grant-taken',
      accountId: '0.0.9001',
      labGrantKey: lab.toStringRaw(),
      labAccountId: '0.0.600',
    })
    const logged: string[] = []
    const opener = grantOpener(deps({ log: (line) => logged.push(line) }))
    await expect(opener(body)).rejects.toThrow(/0\.0\.9001/)
    const [line] = logged
    const grantId = /grant-[0-9a-f]{16}/.exec(line ?? '')?.[0]
    expect(grantId).toBeDefined()
    expect(line).toContain('0.0.9001')
    expect(line).toContain('0.0.700-1796388464-000000001')
    expect(creations[0]?.accountMemo).toBe(`probono:grant:${grantId}`)
  })

  it('keeps working after a failed request', async () => {
    let fail = true
    const open = grantOpener(
      deps({
        countOpenGrants: async (records) => {
          if (fail) {
            fail = false
            throw new MirrorNodeError('blip')
          }
          return records.length
        },
      }),
    )
    await expect(open(body)).rejects.toBeInstanceOf(MirrorNodeError)
    await expect(open(body)).resolves.toMatchObject({ accountId: '0.0.9001' })
  })
})

describe('parseLabGrantKey failures', () => {
  it('keeps the SDK error as the cause of a key it cannot read', () => {
    const error = (() => {
      try {
        parseLabGrantKey(`3022${'00'.repeat(34)}`)
      } catch (caught) {
        return caught
      }
    })()
    expect(error).toBeInstanceOf(OpenGrantError)
    expect((error as OpenGrantError).cause).toBeInstanceOf(Error)
  })
})

describe('OpenGrantError', () => {
  it('carries a reason', () => {
    expect(new OpenGrantError('invalid_request', 'x').reason).toBe('invalid_request')
  })
})
