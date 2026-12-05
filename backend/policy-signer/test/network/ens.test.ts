import type { Client } from '@hiero-ledger/sdk'
import { type PolicyDecision, readTopic } from '@probono/shared'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { decidePayment } from '../../src/decide-payment.ts'
import { decisionMessage, topicPublisher } from '../../src/decision-log.ts'
import { testnetClient } from '../../src/hedera.ts'
import { ensProviderResolver, resolverForNames, sepoliaEnsReader } from '../../src/name-source.ts'
import type { ResolveProvider } from '../../src/provider-resolver.ts'
import { loadOperator, type Operator } from '../../src/settings.ts'
import {
  ENS_GRANT_ID,
  ENS_LEDGER_NOW,
  LAB_NAMESPACE_TWIN,
  ledgerPlanning,
  MISSING_NODE,
  OPEN_MODELS,
  OPEN_MODELS_ACCOUNT,
  RETIRED_NODE,
} from '../support/ens.ts'
import { FEE_PAYER, mirrorTxId, paymentRequest, USDC } from '../support/payments.ts'
import { createScratchTopic, waitFor } from '../support/testnet.ts'

const SPENDS = [
  'Reads ENS on Sepolia only; writes nothing to ENS.',
  'Spends on Hedera testnet, paid by HEDERA_OPERATOR_ID: one scratch topic and five',
  'policy.decision messages on it. The approval names a transaction that is never submitted.',
].join(' ')

const TEST_NODE = 'test.providers.probono.eth'
const OTHER_PAYEE = '0.0.4901002'
const DEAD_RPC = 'http://127.0.0.1:1'

const plan = [OPEN_MODELS, RETIRED_NODE, MISSING_NODE, LAB_NAMESPACE_TWIN]

const cases = [
  {
    name: 'the active provider and its account',
    provider: OPEN_MODELS,
    payTo: OPEN_MODELS_ACCOUNT,
  },
  { name: 'the delisted provider', provider: RETIRED_NODE, payTo: OPEN_MODELS_ACCOUNT },
  { name: 'a name that does not exist', provider: MISSING_NODE, payTo: OPEN_MODELS_ACCOUNT },
  {
    name: 'a name in the labs namespace',
    provider: LAB_NAMESPACE_TWIN,
    payTo: OPEN_MODELS_ACCOUNT,
  },
  { name: 'the active provider with another payee', provider: OPEN_MODELS, payTo: OTHER_PAYEE },
] as const

const expected = [
  { approved: true },
  { approved: false, reason: 'provider_delisted' },
  { approved: false, reason: 'provider_not_found' },
  { approved: false, reason: 'provider_not_found' },
  { approved: false, reason: 'payee_mismatch' },
]

const rpcUrl = process.env.SEPOLIA_RPC_URL?.trim() || null

const shown = (value: unknown) =>
  JSON.stringify(value, (_key, item) => (typeof item === 'bigint' ? item.toString() : item))
const resolve = ensProviderResolver(sepoliaEnsReader(rpcUrl))

let operator: Operator
let client: Client
let receiptTopicId: string
const published: PolicyDecision[] = []

function decide(provider: string, payTo: string, resolver: ResolveProvider = resolve) {
  const log: string[] = []
  const request = paymentRequest({ grantId: ENS_GRANT_ID, provider, payTo, amount: '10000' })
  const decision = decidePayment(request, {
    ledger: ledgerPlanning(plan),
    reservations: [],
    now: ENS_LEDGER_NOW,
    usdcTokenId: USDC,
    facilitatorFeePayer: FEE_PAYER,
    resolve: resolver,
    perCallCap: null,
    log: (line) => log.push(line),
  })
  return { request, decision, log }
}

beforeAll(async () => {
  console.log(SPENDS)
  operator = await loadOperator(process.env)
  client = testnetClient(operator)
  receiptTopicId = await createScratchTopic(client, 'ens-decisions')
  console.log(`scratch receipt log ${receiptTopicId}`)
})

afterAll(() => {
  client?.close()
})

describe('provider names live on Sepolia', () => {
  it('resolves the active provider to its account, with the block it was read at', async () => {
    const resolved = await resolve(OPEN_MODELS)
    console.log(`${OPEN_MODELS} -> ${shown(resolved)}`)
    expect(resolved).toMatchObject({ account: OPEN_MODELS_ACCOUNT, status: 'active' })
    expect(resolved?.block).toBeGreaterThan(10_000_000)
  })

  it('reads the other admitted providers as ENS has them', async () => {
    const retired = await resolve(RETIRED_NODE)
    const test = await resolve(TEST_NODE)
    console.log(`${RETIRED_NODE} -> ${shown(retired)}`)
    console.log(`${TEST_NODE} -> ${shown(test)}`)
    expect(retired).toMatchObject({ account: OPEN_MODELS_ACCOUNT, status: 'delisted' })
    expect(test).toMatchObject({ account: '0.0.4901002', status: 'active' })
  })

  it('decides each payment request by the names, each refusal with its own reason', async () => {
    const publish = topicPublisher(client, receiptTopicId)
    for (const [index, { name, provider, payTo }] of cases.entries()) {
      const { request, decision } = decide(provider, payTo)
      const outcome = await decision
      console.log(`${name}: ${shown(outcome)}`)
      expect(outcome).toMatchObject(expected[index] ?? {})
      const message = outcome.approved
        ? decisionMessage(request, {
            ...outcome,
            transactionId: mirrorTxId(operator.operatorAccountId, Math.floor(Date.now() / 1000)),
          })
        : decisionMessage(request, outcome)
      await publish(message)
      published.push(message)
    }
  })

  it('puts the resolved account and the Sepolia block on every decision that resolved a name', async () => {
    const read = await waitFor(
      () => readTopic({ topicId: receiptTopicId }),
      (topic) => topic.messages.length >= cases.length,
      `${cases.length} decisions on ${receiptTopicId}`,
    )
    const decisions = read.messages.map(({ message }) => message as PolicyDecision)
    expect(decisions).toEqual(published)
    for (const decision of decisions) {
      console.log(`on ${receiptTopicId}: ${shown(decision)}`)
      if (decision.reason === 'provider_not_found') {
        expect(decision).not.toHaveProperty('resolvedAccount')
      } else {
        expect(decision.resolvedAccount).toBe(OPEN_MODELS_ACCOUNT)
        expect(decision.ensBlock).toBeGreaterThan(10_000_000)
      }
    }
  })

  it('refuses with resolver_failed when the RPC is a dead port, and logs the cause', async () => {
    const dead = resolverForNames({ source: 'ens', rpcUrl: DEAD_RPC })
    const { decision, log } = decide(OPEN_MODELS, OPEN_MODELS_ACCOUNT, dead)
    const outcome = await decision
    console.log(`dead RPC: ${shown(outcome)}; log: ${log.join(' | ')}`)
    expect(outcome).toEqual({ approved: false, reason: 'resolver_failed', resolved: null })
    expect(log.join('\n')).toContain('ENS read failed')
  })
})
