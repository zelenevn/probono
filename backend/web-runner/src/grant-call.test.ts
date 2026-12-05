import { PrivateKey } from '@hiero-ledger/sdk'
import { priceProbe, ToolsError } from '@probono/tools'
import { afterEach, describe, expect, it } from 'vitest'
import { fakeNames, fakeSigner, LAB_ACCOUNT, policyKey, scratchDir } from '../test/support/fakes.ts'
import { ENDPOINT, fakeGateway, PROVIDER_ACCOUNT, PROVIDER_NAME } from '../test/support/payments.ts'
import { grantCallWithKeyInMemory } from './grant-call.ts'

let remove: (() => Promise<void>) | undefined

afterEach(async () => {
  await remove?.()
  remove = undefined
})

const cases: {
  name: string
  entry: { account: string; status: 'active' | 'delisted' | 'unknown'; endpoint?: string } | null
  reason: string
  detail: string
}[] = [
  {
    name: 'an unresolved provider',
    entry: null,
    reason: 'name_unresolved',
    detail: `${PROVIDER_NAME} does not resolve under providers.probono.eth`,
  },
  {
    name: 'an inactive provider',
    entry: { account: PROVIDER_ACCOUNT, status: 'delisted', endpoint: ENDPOINT },
    reason: 'provider_not_active',
    detail: `${PROVIDER_NAME} has status delisted`,
  },
  {
    name: 'a provider with no endpoint',
    entry: { account: PROVIDER_ACCOUNT, status: 'active' },
    reason: 'name_unresolved',
    detail: `${PROVIDER_NAME} has no endpoint record (agent-endpoint), so it cannot be called by name`,
  },
  {
    name: 'a quote paying another account than the name resolves to',
    entry: { account: '0.0.999', status: 'active', endpoint: ENDPOINT },
    reason: 'quote_invalid',
    detail: `the quote pays ${PROVIDER_ACCOUNT}, but ${PROVIDER_NAME} resolves to 0.0.999`,
  },
]

describe('grant call with the key in memory', () => {
  it.each(cases)('refuses $name before anything is signed', async ({ entry, reason, detail }) => {
    const scratch = await scratchDir()
    remove = scratch.remove
    const signer = fakeSigner()
    let asked = 0
    signer.requestPayment = async () => {
      asked += 1
      return { approved: false, reason: 'not_in_plan' }
    }
    const gateway = fakeGateway()
    const quotes: bigint[] = []
    const failure = await grantCallWithKeyInMemory(
      {
        grantId: 'grant-0000000000000001',
        providerName: PROVIDER_NAME,
        maxAmount: 100_000n,
        request: priceProbe('m-1'),
      },
      {
        signer,
        resolve: fakeNames(entry ? { [PROVIDER_NAME]: entry } : {}),
        policyKey: policyKey.publicKey,
        recordsDir: scratch.dir,
        fetch: gateway.fetch,
        loadKey: async (grantId) => ({
          grantId,
          accountId: '0.0.9001',
          labAccountId: LAB_ACCOUNT,
          privateKey: PrivateKey.generateED25519(),
        }),
      },
      {
        onQuote: async (amount) => {
          quotes.push(amount)
        },
        onSigned: async () => undefined,
      },
    ).catch((error: unknown) => error)
    expect(failure).toBeInstanceOf(ToolsError)
    expect([(failure as ToolsError).reason, (failure as ToolsError).detail]).toEqual([
      reason,
      detail,
    ])
    expect([asked, gateway.paid]).toEqual([0, 0])
  })
})
