import type { PublicKey } from '@hiero-ledger/sdk'
import { config } from '@probono/shared'
import {
  type GrantCallInput,
  type GrantCallResult,
  type GrantKey,
  grantPaymentSigner,
  type NameResolver,
  type PaymentSigner,
  paidCall,
  type SignerClient,
  ToolsError,
} from '@probono/tools'

export type InMemoryGrantCallDeps = {
  signer: SignerClient
  resolve: NameResolver
  policyKey: PublicKey
  recordsDir: string
  loadKey: (grantId: string) => Promise<GrantKey>
  fetch?: typeof fetch
}

export type PaymentHooks = {
  onQuote(amount: bigint): Promise<void>
  onSigned(transactionId: string): Promise<void>
}

async function payableProvider(name: string, resolve: NameResolver, override?: string) {
  const resolved = await resolve(name, 'providers')
  if (!resolved) {
    throw new ToolsError(
      'name_unresolved',
      `${name} does not resolve under providers.${config.ens.parent}`,
    )
  }
  if (resolved.status !== 'active') {
    throw new ToolsError('provider_not_active', `${name} has status ${resolved.status}`)
  }
  const endpoint = override ?? resolved.endpoint
  if (!endpoint) {
    throw new ToolsError(
      'name_unresolved',
      `${name} has no endpoint record (agent-endpoint), so it cannot be called by name`,
    )
  }
  return { account: resolved.account, endpoint }
}

export async function grantCallWithKeyInMemory(
  input: GrantCallInput,
  deps: InMemoryGrantCallDeps,
  hooks?: PaymentHooks,
): Promise<GrantCallResult> {
  const provider = await payableProvider(input.providerName, deps.resolve, input.providerUrl)
  const grant = await deps.loadKey(input.grantId)
  const payer = grantPaymentSigner({
    signer: deps.signer,
    grant,
    provider: input.providerName,
    providerAccount: provider.account,
    model: input.request.model,
    policyKey: deps.policyKey,
  })
  const watched: PaymentSigner = {
    async signPayment(quote) {
      await hooks?.onQuote(quote.amount)
      const signed = await payer.signPayment(quote)
      await hooks?.onSigned(signed.transactionId)
      return signed
    },
  }
  const result = await paidCall(provider.endpoint, input.request, watched, {
    maxAmount: input.maxAmount,
    fetch: deps.fetch,
    recordsDir: deps.recordsDir,
  })
  return { ...result, grantId: input.grantId, grantAccount: grant.accountId }
}
