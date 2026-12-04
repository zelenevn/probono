import { PrivateKey } from '@hiero-ledger/sdk'
import { MirrorNodeError } from '@probono/shared'
import { beforeEach, describe, expect, it } from 'vitest'
import { mirrorForm, tableFetch, tempRegistryPath } from '../test/support/fakes.ts'
import { buildGrantKey } from './grant-key.ts'
import { openRegistryFromLedger, runRebuild } from './rebuild-command.ts'
import { type GrantRecord, loadRegistry, saveRegistry } from './registry.ts'
import { creationMemo, grantAccountMemo } from './registry-rebuild.ts'

const BASE = 'https://mirror.test'
const OPERATOR = '0.0.700'
const OPERATOR_CREATED = '10.000000000'
const policy = PrivateKey.generateED25519().publicKey
const refund = PrivateKey.generateED25519().publicKey
const lab = PrivateKey.generateED25519().publicKey

const record: GrantRecord = {
  grantId: 'grant-rebuild-01',
  accountId: '0.0.1001',
  labGrantKey: lab.toStringRaw(),
  labAccountId: '0.0.600',
}

function mirrorKey() {
  return mirrorForm(buildGrantKey({ policy, lab, refund }))
}

const deletedGrant = 'grant-rebuild-02'

function fakeMirror(failing = false, withDeleted = false) {
  const creations = `/api/v1/transactions?account.id=${OPERATOR}&transactiontype=CRYPTOCREATEACCOUNT&order=asc&limit=100&timestamp=gte:${OPERATOR_CREATED}`
  const table: Record<string, unknown> = {
    [`/api/v1/accounts/${OPERATOR}`]: {
      account: OPERATOR,
      memo: '',
      key: null,
      created_timestamp: OPERATOR_CREATED,
      deleted: false,
    },
    [creations]: {
      transactions: [
        {
          transaction_id: `${OPERATOR}-100-000000000`,
          consensus_timestamp: '101.000000000',
          result: 'SUCCESS',
          name: 'CRYPTOCREATEACCOUNT',
          memo_base64: Buffer.from(creationMemo(record.grantId, record.labAccountId)).toString(
            'base64',
          ),
          entity_id: record.accountId,
          token_transfers: [],
        },
        ...(withDeleted
          ? [
              {
                transaction_id: `${OPERATOR}-110-000000000`,
                consensus_timestamp: '111.000000000',
                result: 'SUCCESS',
                name: 'CRYPTOCREATEACCOUNT',
                memo_base64: Buffer.from(creationMemo(deletedGrant, '0.0.600')).toString('base64'),
                entity_id: '0.0.1002',
                token_transfers: [],
              },
            ]
          : []),
        {
          transaction_id: `${OPERATOR}-90-000000000`,
          consensus_timestamp: '91.000000000',
          result: 'SUCCESS',
          name: 'CRYPTOCREATEACCOUNT',
          memo_base64: '',
          entity_id: '0.0.999',
          token_transfers: [],
        },
      ],
      links: { next: null },
    },
    '/api/v1/accounts/0.0.1002': {
      account: '0.0.1002',
      memo: grantAccountMemo(deletedGrant),
      key: mirrorKey(),
      created_timestamp: '111.000000000',
      deleted: true,
    },
    [`/api/v1/accounts/${record.accountId}`]: {
      account: record.accountId,
      memo: grantAccountMemo(record.grantId),
      key: mirrorKey(),
      created_timestamp: '101.000000000',
      deleted: false,
    },
  }
  return tableFetch(table, failing ? 'all' : [])
}

let registryPath: string

beforeEach(() => {
  registryPath = tempRegistryPath('rebuild')
})

function run(write = false, failing = false, withDeleted = false) {
  return runRebuild({
    operatorAccountId: OPERATOR,
    policyPublicKeyHex: policy.toStringRaw(),
    registryPath,
    mirror: { baseUrl: BASE, fetch: fakeMirror(failing, withDeleted) },
    write,
  })
}

const fileOnly: GrantRecord = {
  grantId: 'grant-file-only',
  accountId: '0.0.1009',
  labGrantKey: lab.toStringRaw(),
  labAccountId: '0.0.600',
}

describe('runRebuild', () => {
  it('reports the rebuilt registry equal to the file', async () => {
    await saveRegistry(registryPath, [record])
    await expect(run()).resolves.toEqual({
      rebuilt: [record],
      skipped: [],
      otherPolicy: [],
      file: [record],
      equal: true,
      written: false,
    })
  })

  it('reports a difference and leaves the file alone', async () => {
    const other = { ...record, labAccountId: '0.0.601' }
    await saveRegistry(registryPath, [other])
    await expect(run()).resolves.toEqual({
      rebuilt: [record],
      skipped: [],
      otherPolicy: [],
      file: [other],
      equal: false,
      written: false,
    })
    expect(loadRegistry(registryPath)).toEqual([other])
  })

  it('writes the rebuilt registry into a missing file when asked', async () => {
    await expect(run(true)).resolves.toEqual({
      rebuilt: [record],
      skipped: [],
      otherPolicy: [],
      file: [],
      equal: false,
      written: true,
    })
    expect(loadRegistry(registryPath)).toEqual([record])
  })

  it('merges with the file on write and never drops an entry', async () => {
    await saveRegistry(registryPath, [fileOnly, { ...record, labAccountId: '0.0.601' }])
    const stale = { ...record, labAccountId: '0.0.601' }
    await expect(run(true)).resolves.toEqual({
      rebuilt: [record],
      skipped: [],
      otherPolicy: [],
      file: [fileOnly, stale],
      equal: false,
      written: true,
    })
    expect(loadRegistry(registryPath)).toEqual([fileOnly, record])
  })

  it('lists what it skipped', async () => {
    await saveRegistry(registryPath, [record])
    await expect(run(false, false, true)).resolves.toEqual({
      rebuilt: [record],
      skipped: [{ accountId: '0.0.1002', grantId: deletedGrant, reason: 'account_deleted' }],
      otherPolicy: [],
      file: [record],
      equal: true,
      written: false,
    })
  })

  it('fails, and writes nothing, when the Mirror Node fails', async () => {
    await expect(run(true, true)).rejects.toBeInstanceOf(MirrorNodeError)
    expect(loadRegistry(registryPath)).toEqual([])
  })
})

describe('openRegistryFromLedger', () => {
  function open(failing = false) {
    return openRegistryFromLedger({
      operatorAccountId: OPERATOR,
      policyPublicKeyHex: policy.toStringRaw(),
      registryPath,
      mirror: { baseUrl: BASE, fetch: fakeMirror(failing, true) },
    })
  }

  it('builds the registry from the ledger when no file exists and caches it', async () => {
    const { registry, skipped } = await open()
    expect(registry.list()).toEqual([record])
    expect(skipped).toEqual([
      { accountId: '0.0.1002', grantId: deletedGrant, reason: 'account_deleted' },
    ])
    expect(loadRegistry(registryPath)).toEqual([record])
  })

  it('uses the ledger, not the file', async () => {
    await saveRegistry(registryPath, [fileOnly, { ...record, labAccountId: '0.0.601' }])
    const { registry } = await open()
    expect(registry.list()).toEqual([record])
    expect(loadRegistry(registryPath)).toEqual([record])
  })

  it('refuses when the ledger cannot be read, and leaves the file alone', async () => {
    await saveRegistry(registryPath, [fileOnly])
    await expect(open(true)).rejects.toBeInstanceOf(MirrorNodeError)
    expect(loadRegistry(registryPath)).toEqual([fileOnly])
  })
})
