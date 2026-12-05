import type { AddressInfo } from 'node:net'
import { PrivateKey } from '@hiero-ledger/sdk'
import {
  canonicalBytes,
  config,
  encodeMessage,
  type GrantRequest,
  type PolicyDecision,
} from '@probono/shared'
import { createEnsReader } from '@probono/shared/ens'
import { afterEach, describe, expect, it } from 'vitest'
import { fakeEnsClient } from '../test/support/ens.ts'
import { tableFetch, tempRegistryPath } from '../test/support/fakes.ts'
import {
  FEE_PAYER,
  labSignature,
  mirrorTxId,
  NODE_1,
  PAYEE,
  paymentRequest,
  USDC,
  writeProviderDirectory,
} from '../test/support/payments.ts'
import {
  type AppSettings,
  closingJobFor,
  restoredReservations,
  signerDeps,
  wireSigner,
} from './app.ts'
import { labResolver } from './name-source.ts'
import type { PreparedTransfer } from './payment-transfer.ts'
import { MemoryGrantRegistry } from './registry.ts'
import { lapseOf, ReservationStore } from './reservations.ts'
import { oneAtATimePerKey } from './serialized.ts'
import { createSignerServer } from './server.ts'
import { loadSettings } from './settings.ts'

const BASE = 'https://mirror.test'
const GRANT = '0.0.500'
const LAB = '0.0.600'
const OPERATOR = '0.0.700'
const DONOR = '0.0.801'
const CREATED = '100.000000000'
const grantId = 'grant-app-0001'
const TOKEN = 'app-test-token-0123456789abcdef0123456789'
const RECEIPTS = config.topics.receipts.id
const labKey = PrivateKey.generateED25519()

function providerDirectory(): string {
  const path = tempRegistryPath('app-providers').replace(/grants\.json$/, 'providers.json')
  return writeProviderDirectory(path, { [NODE_1]: { account: PAYEE, status: 'active' } })
}

const settings: AppSettings = {
  policyKey: PrivateKey.generateED25519(),
  refundKey: PrivateKey.generateED25519(),
  maxOpenGrants: 1,
  maxOpenGrantsPerLab: 3,
  maxGrantsPerLabPerDay: 10,
  operatorAccountId: OPERATOR,
  facilitatorFeePayer: config.facilitator.feePayer,
  usdcTokenId: USDC,
  requestTopicId: config.topics.requests.id,
  receiptTopicId: RECEIPTS,
  names: { source: 'file', path: providerDirectory() },
  perCallCap: null,
  mirrorNodeUrl: BASE,
  grantsToken: TOKEN,
}

const grantRequest: GrantRequest = {
  v: 1,
  type: 'grant.request',
  grantId,
  lab: 'lab-a.labs.probono.eth',
  title: 'App test',
  specUri: 'https://example.org/spec.md',
  specHash: 'a'.repeat(64),
  plan: [{ provider: NODE_1, model: 'm', calls: 2, unitPrice: '10000' }],
  budget: '20000',
  fundBy: 4_000_000_000,
  spendBy: 4_000_000_000,
  account: GRANT,
}

function routes(): Record<string, unknown> {
  const feed = `/api/v1/topics/${config.topics.requests.id}/messages?sequencenumber=gte:1&order=asc&limit=100`
  return {
    [feed]: {
      messages: [
        {
          topic_id: config.topics.requests.id,
          sequence_number: 1,
          consensus_timestamp: '150.000000000',
          payer_account_id: LAB,
          message: Buffer.from(encodeMessage(grantRequest)).toString('base64'),
        },
      ],
      links: { next: null },
    },
    [`/api/v1/accounts/${GRANT}`]: {
      account: GRANT,
      memo: `probono:grant:${grantId}`,
      key: null,
      created_timestamp: CREATED,
      deleted: false,
    },
    [`/api/v1/transactions?account.id=${GRANT}&order=asc&limit=100&timestamp=gte:${CREATED}`]: {
      transactions: [
        {
          transaction_id: `${DONOR}-200-000000000`,
          consensus_timestamp: '200.000000001',
          result: 'SUCCESS',
          name: 'CRYPTOTRANSFER',
          memo_base64: '',
          entity_id: null,
          token_transfers: [
            { token_id: USDC, account: DONOR, amount: -25000, is_approval: false },
            { token_id: USDC, account: GRANT, amount: 25000, is_approval: false },
          ],
        },
      ],
      links: { next: null },
    },
    [`/api/v1/accounts/${GRANT}/tokens?token.id=${USDC}`]: {
      tokens: [{ token_id: USDC, balance: 25000 }],
      links: { next: null },
    },
  }
}

function fakeMirror(failing = false) {
  const table = routes()
  return tableFetch(table, failing ? 'all' : [])
}

let close: (() => Promise<void>) | undefined

afterEach(async () => {
  await close?.()
  close = undefined
})

function preparedAt(validStart: number, index: number): PreparedTransfer {
  const transactionId = mirrorTxId(FEE_PAYER, validStart, index)
  return {
    transactionId,
    lapsesAt: lapseOf(transactionId),
    signedBase64: async () => Buffer.from(transactionId).toString('base64'),
  }
}

async function start(
  fetchImpl: typeof fetch,
  reservations = new ReservationStore(),
  appSettings: AppSettings = settings,
  resolveLab: ReturnType<typeof labResolver> | null = null,
) {
  const registry = new MemoryGrantRegistry()
  await registry.inOpeningTurn((turn) =>
    turn.add({
      grantId,
      accountId: GRANT,
      labGrantKey: labKey.publicKey.toStringRaw(),
      labAccountId: LAB,
    }),
  )
  let created = 0
  let prepared = 0
  const published: PolicyDecision[] = []
  const server = createSignerServer({
    ...signerDeps({
      settings: appSettings,
      registry,
      reservations,
      inTurn: oneAtATimePerKey(),
      closingNeedsOperator: () => [],
      mirror: { fetch: fetchImpl },
      resolveLab,
      createAccount: async () => {
        created += 1
        return { accountId: '0.0.9001', transactionId: `${OPERATOR}-1-000000001` }
      },
      prepareTransfer: () => {
        prepared += 1
        return preparedAt(Math.floor(Date.now() / 1000) - 5, prepared)
      },
      publish: async (message) => {
        published.push(message)
      },
    }),
    log: () => undefined,
  })
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done))
  close = () => new Promise((done) => server.close(() => done()))
  const { port } = server.address() as AddressInfo
  const call = async (method: string, path: string, body?: unknown, token = TOKEN) => {
    const response = await fetch(`http://127.0.0.1:${port}${path}`, {
      method,
      body: body === undefined ? undefined : JSON.stringify(body),
      headers:
        body === undefined
          ? {}
          : { 'content-type': 'application/json', authorization: `Bearer ${token}` },
    })
    return { status: response.status, body: await response.json() }
  }
  const pay = async (overrides: Record<string, unknown> = {}, signer = labKey) => {
    const body = {
      ...paymentRequest({
        requestId: `req-${prepared}-${Math.random().toString(16).slice(2, 8)}`,
        grantId,
        model: 'm',
        requestedAt: Math.floor(Date.now() / 1000),
      }),
      ...overrides,
    }
    const response = await fetch(`http://127.0.0.1:${port}/payments`, {
      method: 'POST',
      body: JSON.stringify(body),
      headers: {
        'content-type': 'application/json',
        'x-probono-signature': labSignature(body, signer),
      },
    })
    return { status: response.status, body: await response.json() }
  }
  const openSigned = async (body: Record<string, unknown>, key: PrivateKey) => {
    const response = await fetch(`http://127.0.0.1:${port}/grants`, {
      method: 'POST',
      body: JSON.stringify(body),
      headers: {
        'content-type': 'application/json',
        'x-probono-lab-key': key.publicKey.toStringDer(),
        'x-probono-lab-signature': Buffer.from(key.sign(canonicalBytes(body))).toString('hex'),
      },
    })
    return { status: response.status, body: await response.json() }
  }
  return { call, pay, openSigned, created: () => created, published, registry, reservations }
}

function withReceipts(fetchImpl: typeof fetch, published: PolicyDecision[]): typeof fetch {
  return (async (input: URL | string, init?: RequestInit) => {
    const url = new URL(input)
    if (!url.pathname.startsWith(`/api/v1/topics/${RECEIPTS}/messages`)) {
      return fetchImpl(input, init)
    }
    const now = Math.floor(Date.now() / 1000)
    const messages = published.map((message, index) => ({
      topic_id: RECEIPTS,
      sequence_number: index + 1,
      consensus_timestamp: `${now - 2}.00000000${index}`,
      payer_account_id: OPERATOR,
      message: Buffer.from(encodeMessage(message)).toString('base64'),
    }))
    return new Response(JSON.stringify({ messages, links: { next: null } }))
  }) as typeof fetch
}

describe('payments through the wired signer', () => {
  it('approves a signed payment, publishes it and shows it reserved on the grant', async () => {
    const { pay, call, published } = await start(fakeMirror())
    const answer = await pay()
    expect(answer).toMatchObject({ status: 200, body: { approved: true } })
    expect(published).toMatchObject([
      { type: 'policy.decision', approved: true, txId: answer.body.transactionId },
    ])
    const view = await call('GET', `/grants/${grantId}`)
    expect(view.body).toMatchObject({
      reserved: '10000',
      spendable: '10000',
      reservations: [
        {
          transactionId: answer.body.transactionId,
          amount: '10000',
          lapsesAt: answer.body.lapsesAt,
        },
      ],
    })
  })

  it('refuses a payee the provider directory does not give for the name', async () => {
    const { pay } = await start(fakeMirror())
    await expect(pay({ payTo: '0.0.11718304' })).resolves.toEqual({
      status: 200,
      body: { approved: false, reason: 'payee_mismatch' },
    })
  })

  it('reads names from ENS with the default settings, so a dead RPC refuses with resolver_failed', async () => {
    const defaults = await loadSettings({
      HEDERA_OPERATOR_ID: '0.0.11700642',
      HEDERA_OPERATOR_KEY: PrivateKey.generateED25519().toStringDer(),
      POLICY_KEY: PrivateKey.generateED25519().toStringDer(),
      REFUND_KEY: PrivateKey.generateED25519().toStringDer(),
      POLICY_SIGNER_TOKEN: TOKEN,
      POLICY_SIGNER_DB_URL: 'postgres://signer:signer@127.0.0.1:1/signer',
      SEPOLIA_RPC_URL: 'http://127.0.0.1:1',
    })
    expect(defaults.names).toEqual({ source: 'ens', rpcUrl: 'http://127.0.0.1:1' })
    const { pay, published } = await start(fakeMirror(), new ReservationStore(), {
      ...settings,
      names: defaults.names,
    })
    await expect(pay()).resolves.toEqual({
      status: 200,
      body: { approved: false, reason: 'resolver_failed' },
    })
    expect(published).toMatchObject([{ approved: false, reason: 'resolver_failed' }])
  })

  it('refuses an amount above PER_CALL_CAP_USDC with its own reason', async () => {
    const { pay } = await start(fakeMirror(), new ReservationStore(), {
      ...settings,
      perCallCap: 9_999n,
    })
    await expect(pay()).resolves.toEqual({
      status: 200,
      body: { approved: false, reason: 'amount_above_call_cap' },
    })
  })

  it('answers 401 to a request signed by another key and publishes nothing', async () => {
    const { pay, published, reservations } = await start(fakeMirror())
    await expect(pay({}, PrivateKey.generateED25519())).resolves.toMatchObject({
      status: 401,
      body: { error: 'unauthorized' },
    })
    expect(published).toEqual([])
    expect(reservations.all()).toEqual([])
  })

  it('rebuilds after a restart the reservations it held before', async () => {
    const before = await start(fakeMirror())
    await before.pay()
    await before.pay()
    const held = before.reservations.all()
    expect(held).toHaveLength(2)
    let waited = 0
    const restored = await restoredReservations({
      settings,
      registry: before.registry,
      mirror: { fetch: withReceipts(fakeMirror(), before.published) },
      wait: async (ms) => {
        waited = ms
      },
    })
    expect(waited).toBe(10_000)
    expect(restored.all()).toEqual(held)
    const after = await start(fakeMirror(), restored)
    await expect(after.pay()).resolves.toMatchObject({
      body: { approved: false, reason: 'over_budget' },
    })
  })
})

describe('the wired signer', () => {
  it('derives a grant from the Mirror Node and the request feed', async () => {
    const { call } = await start(fakeMirror())
    const response = await call('GET', `/grants/${grantId}`)
    expect(response.status).toBe(200)
    expect(response.body).toMatchObject({
      state: 'active',
      spendingAllowed: true,
      accepted: '20000',
      excess: '5000',
      balance: '25000',
      reserved: '0',
      spendable: '20000',
      reservations: [],
      checkHolds: true,
      terms: { budget: '20000' },
    })
  })

  it('answers 502 when the Mirror Node fails, not a grant with zero contributions', async () => {
    const { call } = await start(fakeMirror(true))
    const response = await call('GET', `/grants/${grantId}`)
    expect(response.status).toBe(502)
    expect(response.body.error).toBe('mirror_unavailable')
    expect(response.body).not.toHaveProperty('contributions')
  })

  it('serves the public half of the policy key', async () => {
    const { call } = await start(fakeMirror())
    await expect(call('GET', '/policy-key')).resolves.toEqual({
      status: 200,
      body: { type: 'ED25519', key: settings.policyKey.publicKey.toStringRaw() },
    })
  })

  it('refuses a new grant once the open ones reach the limit, counted from the ledger', async () => {
    const { call, created } = await start(fakeMirror())
    const response = await call('POST', '/grants', {
      labGrantKey: PrivateKey.generateED25519().publicKey.toStringRaw(),
      labAccountId: LAB,
    })
    expect(response).toEqual({
      status: 409,
      body: { error: 'too_many_open_grants', detail: expect.stringContaining('limit is 1') },
    })
    expect(created()).toBe(0)
  })

  it('counts a grant it cannot read as open, so it creates nothing at the limit', async () => {
    const { call, created } = await start(fakeMirror(true))
    const response = await call('POST', '/grants', {
      labGrantKey: PrivateKey.generateED25519().publicKey.toStringRaw(),
      labAccountId: LAB,
    })
    expect(response).toEqual({
      status: 409,
      body: { error: 'too_many_open_grants', detail: expect.stringContaining('limit is 1') },
    })
    expect(created()).toBe(0)
  })

  it('answers 401 to a POST with the wrong token and creates nothing', async () => {
    const { call, created } = await start(fakeMirror())
    const body = {
      labGrantKey: PrivateKey.generateED25519().publicKey.toStringRaw(),
      labAccountId: LAB,
    }
    const response = await call('POST', '/grants', body, 'wrong-token-0123456789abcdef0123456789')
    expect(response.status).toBe(401)
    expect(created()).toBe(0)
  })
})

describe('a grant opened with the lab signature, names from a faked ENS', () => {
  const OTHER_LAB = '0.0.602'
  const labAccountKey = PrivateKey.generateED25519()
  const otherLabKey = PrivateKey.generateED25519()
  const roomy = { ...settings, maxOpenGrants: 10, maxOpenGrantsPerLab: 1 }
  const ens = createEnsReader({
    client: fakeEnsClient({
      'lab-a.labs.probono.eth': { 'hedera.account': LAB, status: 'active' },
      'lab-b.labs.probono.eth': { 'hedera.account': OTHER_LAB },
      'gone.labs.probono.eth': { 'hedera.account': OTHER_LAB, status: 'delisted' },
    }),
  })

  function mirrorWithLabs() {
    return tableFetch({
      ...routes(),
      [`/api/v1/accounts/${LAB}`]: {
        account: LAB,
        memo: '',
        key: { _type: 'ED25519', key: labAccountKey.publicKey.toStringRaw() },
        created_timestamp: CREATED,
        deleted: false,
      },
      [`/api/v1/accounts/${OTHER_LAB}`]: {
        account: OTHER_LAB,
        memo: '',
        key: { _type: 'ED25519', key: otherLabKey.publicKey.toStringRaw() },
        created_timestamp: CREATED,
        deleted: false,
      },
    })
  }

  function signedBody(labAccountId: string, labName: string) {
    return {
      labGrantKey: PrivateKey.generateED25519().publicKey.toStringRaw(),
      labAccountId,
      labName,
      requestedAt: Math.floor(Date.now() / 1000),
      nonce: `nonce-${Math.random().toString(16).slice(2)}-0123456789`,
    }
  }

  it('opens a grant for a registered lab that signed with its account key', async () => {
    const { openSigned, created, registry } = await start(
      mirrorWithLabs(),
      new ReservationStore(),
      roomy,
      labResolver(ens),
    )
    const response = await openSigned(signedBody(OTHER_LAB, 'lab-b.labs.probono.eth'), otherLabKey)
    expect(response).toMatchObject({ status: 201, body: { accountId: '0.0.9001' } })
    expect(created()).toBe(1)
    expect((await registry.list()).map((record) => record.labAccountId)).toEqual([LAB, OTHER_LAB])
  })

  it('refuses a lab that already holds the per-lab limit of open grants', async () => {
    const { openSigned, created } = await start(
      mirrorWithLabs(),
      new ReservationStore(),
      roomy,
      labResolver(ens),
    )
    const response = await openSigned(signedBody(LAB, 'lab-a.labs.probono.eth'), labAccountKey)
    expect(response).toMatchObject({ status: 409, body: { error: 'too_many_open_grants_for_lab' } })
    expect(created()).toBe(0)
  })

  it('applies the per-lab limit to the token path too', async () => {
    const { call, created } = await start(mirrorWithLabs(), new ReservationStore(), roomy)
    const response = await call('POST', '/grants', {
      labGrantKey: PrivateKey.generateED25519().publicKey.toStringRaw(),
      labAccountId: LAB,
    })
    expect(response).toMatchObject({ status: 409, body: { error: 'too_many_open_grants_for_lab' } })
    expect(created()).toBe(0)
  })

  it('refuses a lab past its grants for the day on both paths, counting an unreadable new account as created', async () => {
    const daily = {
      ...settings,
      maxOpenGrants: 10,
      maxOpenGrantsPerLab: 10,
      maxGrantsPerLabPerDay: 1,
    }
    const { call, openSigned, created } = await start(
      mirrorWithLabs(),
      new ReservationStore(),
      daily,
      labResolver(ens),
    )
    const first = await call('POST', '/grants', {
      labGrantKey: PrivateKey.generateED25519().publicKey.toStringRaw(),
      labAccountId: LAB,
    })
    expect(first.status).toBe(201)
    const second = await call('POST', '/grants', {
      labGrantKey: PrivateKey.generateED25519().publicKey.toStringRaw(),
      labAccountId: LAB,
    })
    expect(second).toMatchObject({ status: 429, body: { error: 'too_many_grants_for_lab_today' } })
    await expect(
      openSigned(signedBody(LAB, 'lab-a.labs.probono.eth'), labAccountKey),
    ).resolves.toMatchObject({ status: 429, body: { error: 'too_many_grants_for_lab_today' } })
    expect(created()).toBe(1)
  })

  it('refuses a delisted lab and a name that resolves to another account', async () => {
    const { openSigned, created } = await start(
      mirrorWithLabs(),
      new ReservationStore(),
      roomy,
      labResolver(ens),
    )
    await expect(
      openSigned(signedBody(OTHER_LAB, 'gone.labs.probono.eth'), otherLabKey),
    ).resolves.toMatchObject({ status: 403, body: { error: 'lab_delisted' } })
    await expect(
      openSigned(signedBody(OTHER_LAB, 'lab-a.labs.probono.eth'), otherLabKey),
    ).resolves.toMatchObject({ status: 403, body: { error: 'lab_name_mismatch' } })
    expect(created()).toBe(0)
  })

  it('refuses the signed path when the signer reads names from a file', async () => {
    const { openSigned } = await start(mirrorWithLabs(), new ReservationStore(), roomy)
    await expect(
      openSigned(signedBody(OTHER_LAB, 'lab-b.labs.probono.eth'), otherLabKey),
    ).resolves.toMatchObject({ status: 403, body: { error: 'names_not_from_ens' } })
  })

  it('answers 502 when ENS cannot be read', async () => {
    const broken = createEnsReader({
      client: {
        getBlockNumber: async () => {
          throw new Error('RPC down')
        },
        getEnsText: async () => null,
      },
    })
    const { openSigned } = await start(
      mirrorWithLabs(),
      new ReservationStore(),
      roomy,
      labResolver(broken),
    )
    await expect(
      openSigned(signedBody(OTHER_LAB, 'lab-b.labs.probono.eth'), otherLabKey),
    ).resolves.toMatchObject({ status: 502, body: { error: 'ens_unavailable' } })
  })
})

describe('the wired closing job', () => {
  it('reads the grant from the Mirror Node and returns its excess to the donor', async () => {
    const registry = new MemoryGrantRegistry()
    await registry.inOpeningTurn((turn) =>
      turn.add({
        grantId,
        accountId: GRANT,
        labGrantKey: labKey.publicKey.toStringRaw(),
        labAccountId: LAB,
      }),
    )
    const steps: unknown[] = []
    const job = closingJobFor({
      settings,
      registry,
      reservations: new ReservationStore(),
      inTurn: oneAtATimePerKey(),
      mirror: { fetch: fakeMirror() },
      submitReturn: async (record, step) => {
        steps.push({ grantId: record.grantId, step })
        return {
          transactionId: `${OPERATOR}-1-000000001`,
          lapsesAt: 0,
          outcome: 'failed',
          detail: 'INVALID_SIGNATURE',
        }
      },
      postClosed: async () => {
        throw new Error('nothing is closed here')
      },
      startupDelaySeconds: 0,
      wait: async () => undefined,
      log: () => undefined,
    })
    await job.tick()
    expect(steps).toEqual([
      {
        grantId,
        step: {
          action: 'transfer',
          kind: 'excess',
          credits: [{ account: DONOR, amount: 5_000n }],
        },
      },
    ])
  })

  it('shows the closing status on GET /grants/:id', async () => {
    const { call } = await start(fakeMirror())
    const { status, body } = await call('GET', `/grants/${grantId}`)
    expect(status).toBe(200)
    expect(body.closing).toEqual({
      status: 'returning_excess',
      needsOperator: [],
      nextStep: {
        action: 'transfer',
        kind: 'excess',
        credits: [{ account: DONOR, amount: '5000' }],
        total: '5000',
      },
    })
    expect(body.contributions).toMatchObject([{ returned: '0', owed: '5000' }])
  })
})

describe('the real wiring of payments and the closing job', () => {
  async function registryWithGrant() {
    const registry = new MemoryGrantRegistry()
    await registry.inOpeningTurn((turn) =>
      turn.add({
        grantId,
        accountId: GRANT,
        labGrantKey: labKey.publicKey.toStringRaw(),
        labAccountId: LAB,
      }),
    )
    return registry
  }

  function gatedMirror(opened: Promise<void>) {
    const inner = fakeMirror()
    let calls = 0
    const fetchImpl = (async (input: URL | string) => {
      calls += 1
      if (calls === 1) await opened
      return inner(input)
    }) as typeof fetch
    return { fetchImpl, calls: () => calls }
  }

  it('gives payments and the closing job the same per-grant turn', async () => {
    let open = (): void => undefined
    const opened = new Promise<void>((resolve) => {
      open = resolve
    })
    const mirror = gatedMirror(opened)
    const submitted: string[] = []
    const wired = wireSigner({
      settings,
      registry: await registryWithGrant(),
      reservations: new ReservationStore(),
      mirror: { fetch: mirror.fetchImpl },
      createAccount: async () => {
        throw new Error('no grant is opened here')
      },
      prepareTransfer: () => preparedAt(Math.floor(Date.now() / 1000) - 5, 1),
      publish: async () => undefined,
      submitReturn: async (record) => {
        submitted.push(record.grantId)
        return {
          transactionId: `${OPERATOR}-1-000000001`,
          lapsesAt: 0,
          outcome: 'failed',
          detail: 'X',
        }
      },
      postClosed: async () => undefined,
      startupDelaySeconds: 0,
      wait: async () => undefined,
      log: () => undefined,
    })
    const request = paymentRequest({
      grantId,
      model: 'm',
      requestedAt: Math.floor(Date.now() / 1000),
    })
    const paying = wired.server.requestPayment(request, labSignature(request, labKey))
    await new Promise((resolve) => setTimeout(resolve, 10))
    const closing = wired.closing.tick()
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(mirror.calls()).toBe(1)
    expect(submitted).toEqual([])
    open()
    await expect(paying).resolves.toMatchObject({ approved: true })
    await closing
    expect(submitted).toEqual([grantId])
  })

  it('shows on GET /grants/:id that the closing job gave up on a grant', async () => {
    const registry = await registryWithGrant()
    const server = createSignerServer({
      ...signerDeps({
        settings,
        registry,
        reservations: new ReservationStore(),
        inTurn: oneAtATimePerKey(),
        mirror: { fetch: fakeMirror() },
        createAccount: async () => {
          throw new Error('no grant is opened here')
        },
        prepareTransfer: () => preparedAt(Math.floor(Date.now() / 1000) - 5, 1),
        publish: async () => undefined,
        closingNeedsOperator: () => ['return_failing'],
      }),
      log: () => undefined,
    })
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done))
    close = () => new Promise((done) => server.close(() => done()))
    const { port } = server.address() as AddressInfo
    const body = await (await fetch(`http://127.0.0.1:${port}/grants/${grantId}`)).json()
    expect(body.closing).toEqual({
      status: 'stopped',
      needsOperator: ['return_failing'],
      nextStep: { action: 'none' },
    })
  })
})
