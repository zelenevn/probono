import type { PublicKey } from '@hiero-ledger/sdk'
import type { InferenceRequest } from '@probono/shared'
import { ToolsError } from './errors.ts'
import { loadGrantKey } from './grant-keys.ts'
import { grantPaymentSigner } from './grant-payer.ts'
import type { NameResolver } from './names.ts'
import { type PaidCallResult, paidCall } from './paid-call.ts'
import { assertActive, noEndpoint, unresolved } from './price-probe.ts'
import type { SignerClient } from './signer-client.ts'

export type GrantCallInput = {
  grantId: string
  providerName: string
  providerUrl?: string
  request: InferenceRequest
  maxAmount: bigint
}

export type GrantCallDeps = {
  signer: SignerClient
  keysDir: string
  resolve: NameResolver
  policyKey: PublicKey
  recordsDir: string
  fetch?: typeof fetch
}

export type GrantCallResult = PaidCallResult & { grantId: string; grantAccount: string }

export async function payableProvider(name: string, resolve: NameResolver, override?: string) {
  const resolved = await resolve(name, 'providers')
  if (!resolved) throw new ToolsError('name_unresolved', unresolved(name))
  assertActive(name, resolved)
  const endpoint = override ?? resolved.endpoint
  if (!endpoint) throw new ToolsError('name_unresolved', noEndpoint(name, 'called'))
  return { account: resolved.account, endpoint }
}

export async function grantCall(
  input: GrantCallInput,
  deps: GrantCallDeps,
): Promise<GrantCallResult> {
  const provider = await payableProvider(input.providerName, deps.resolve, input.providerUrl)
  const grant = await loadGrantKey(deps.keysDir, input.grantId)
  const payer = grantPaymentSigner({
    signer: deps.signer,
    grant,
    provider: input.providerName,
    providerAccount: provider.account,
    model: input.request.model,
    policyKey: deps.policyKey,
  })
  const result = await paidCall(provider.endpoint, input.request, payer, {
    maxAmount: input.maxAmount,
    fetch: deps.fetch,
    recordsDir: deps.recordsDir,
  })
  return { ...result, grantId: input.grantId, grantAccount: grant.accountId }
}
