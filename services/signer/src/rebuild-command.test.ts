import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { proto } from '@hiero-ledger/proto'
import { PrivateKey } from '@hiero-ledger/sdk'
import { MirrorNodeError } from '@probono/shared'
import { beforeEach, describe, expect, it } from 'vitest'
import { buildGrantKey } from './grant-key.ts'
import { runRebuild } from './rebuild-command.ts'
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
  const bytes = proto.Key.encode(buildGrantKey({ policy, lab, refund })._toProtobufKey()).finish()
  return { _type: 'ProtobufEncoded', key: Buffer.from(bytes).toString('hex') }
}

function fakeMirror(failing = false) {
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
    [`/api/v1/accounts/${record.accountId}`]: {
      account: record.accountId,
      memo: grantAccountMemo(record.grantId),
      key: mirrorKey(),
      created_timestamp: '101.000000000',
      deleted: false,
    },
  }
  return (async (input: URL | string) => {
    if (failing) return new Response('busy', { status: 503 })
    const url = new URL(input)
    const key = `${url.pathname}${url.search}`
    if (!(key in table)) return new Response('missing', { status: 404 })
    return new Response(JSON.stringify(table[key]))
  }) as typeof fetch
}

let registryPath: string

beforeEach(() => {
  registryPath = join(mkdtempSync(join(tmpdir(), 'signer-rebuild-')), 'grants.json')
})

function run(write = false, failing = false) {
  return runRebuild({
    operatorAccountId: OPERATOR,
    policyPublicKeyHex: policy.toStringRaw(),
    registryPath,
    mirror: { baseUrl: BASE, fetch: fakeMirror(failing) },
    write,
  })
}

describe('runRebuild', () => {
  it('reports the rebuilt registry equal to the file', async () => {
    saveRegistry(registryPath, [record])
    await expect(run()).resolves.toMatchObject({
      rebuilt: [record],
      file: [record],
      equal: true,
      written: false,
    })
  })

  it('reports a difference and leaves the file alone', async () => {
    const other = { ...record, labAccountId: '0.0.601' }
    saveRegistry(registryPath, [other])
    await expect(run()).resolves.toMatchObject({ equal: false, written: false })
    expect(loadRegistry(registryPath)).toEqual([other])
  })

  it('writes the rebuilt registry when asked', async () => {
    await expect(run(true)).resolves.toMatchObject({ equal: false, written: true })
    expect(loadRegistry(registryPath)).toEqual([record])
  })

  it('fails, and writes nothing, when the Mirror Node fails', async () => {
    await expect(run(true, true)).rejects.toBeInstanceOf(MirrorNodeError)
    expect(loadRegistry(registryPath)).toEqual([])
  })
})
