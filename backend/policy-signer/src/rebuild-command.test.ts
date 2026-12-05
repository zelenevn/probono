import { PrivateKey } from '@hiero-ledger/sdk'
import { MirrorNodeError } from '@probono/shared'
import { beforeEach, describe, expect, it } from 'vitest'
import { mirrorForm, tableFetch } from '../test/support/fakes.ts'
import { buildGrantKey } from './grant-key.ts'
import { openRegistryFromLedger, runRebuild } from './rebuild-command.ts'
import { type GrantRecord, MemoryGrantRegistry } from './registry.ts'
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

let registry: MemoryGrantRegistry

beforeEach(() => {
  registry = new MemoryGrantRegistry()
})

async function store(...records: GrantRecord[]): Promise<void> {
  for (const stored of records) await registry.inOpeningTurn((turn) => turn.add(stored))
}

function run(write = false, failing = false, withDeleted = false) {
  return runRebuild({
    operatorAccountId: OPERATOR,
    policyPublicKeyHex: policy.toStringRaw(),
    registry,
    mirror: { baseUrl: BASE, fetch: fakeMirror(failing, withDeleted) },
    write,
  })
}

const storedOnly: GrantRecord = {
  grantId: 'grant-file-only',
  accountId: '0.0.1009',
  labGrantKey: lab.toStringRaw(),
  labAccountId: '0.0.600',
}

describe('runRebuild', () => {
  it('reports the rebuilt registry equal to the stored one', async () => {
    await store(record)
    await expect(run()).resolves.toEqual({
      rebuilt: [record],
      skipped: [],
      otherPolicy: [],
      stored: [record],
      equal: true,
      written: false,
    })
  })

  it('reports a difference and leaves the registry alone', async () => {
    const other = { ...record, labAccountId: '0.0.601' }
    await store(other)
    await expect(run()).resolves.toEqual({
      rebuilt: [record],
      skipped: [],
      otherPolicy: [],
      stored: [other],
      equal: false,
      written: false,
    })
    await expect(registry.list()).resolves.toEqual([other])
  })

  it('writes the rebuilt registry into an empty registry when asked', async () => {
    await expect(run(true)).resolves.toEqual({
      rebuilt: [record],
      skipped: [],
      otherPolicy: [],
      stored: [],
      equal: false,
      written: true,
    })
    await expect(registry.list()).resolves.toEqual([record])
  })

  it('merges with the registry on write and never drops an entry', async () => {
    const stale = { ...record, labAccountId: '0.0.601' }
    await store(storedOnly, stale)
    await expect(run(true)).resolves.toEqual({
      rebuilt: [record],
      skipped: [],
      otherPolicy: [],
      stored: [storedOnly, stale],
      equal: false,
      written: true,
    })
    await expect(registry.list()).resolves.toEqual([storedOnly, record])
  })

  it('lists what it skipped', async () => {
    await store(record)
    await expect(run(false, false, true)).resolves.toEqual({
      rebuilt: [record],
      skipped: [{ accountId: '0.0.1002', grantId: deletedGrant, reason: 'account_deleted' }],
      otherPolicy: [],
      stored: [record],
      equal: true,
      written: false,
    })
  })

  it('fails, and writes nothing, when the Mirror Node fails', async () => {
    await expect(run(true, true)).rejects.toBeInstanceOf(MirrorNodeError)
    await expect(registry.list()).resolves.toEqual([])
  })
})

describe('openRegistryFromLedger', () => {
  function open(failing = false) {
    return openRegistryFromLedger({
      operatorAccountId: OPERATOR,
      policyPublicKeyHex: policy.toStringRaw(),
      registry,
      mirror: { baseUrl: BASE, fetch: fakeMirror(failing, true) },
    })
  }

  it('builds the registry from the ledger when it is empty', async () => {
    const opened = await open()
    expect(opened.registry).toBe(registry)
    await expect(registry.list()).resolves.toEqual([record])
    expect(opened.skipped).toEqual([
      { accountId: '0.0.1002', grantId: deletedGrant, reason: 'account_deleted' },
    ])
  })

  it('uses the ledger, not what was stored', async () => {
    await store(storedOnly, { ...record, labAccountId: '0.0.601' })
    await open()
    await expect(registry.list()).resolves.toEqual([record])
  })

  it('refuses when the ledger cannot be read, and leaves the registry alone', async () => {
    await store(storedOnly)
    await expect(open(true)).rejects.toBeInstanceOf(MirrorNodeError)
    await expect(registry.list()).resolves.toEqual([storedOnly])
  })
})
