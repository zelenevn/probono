import type { InferenceRequest } from '@probono/shared'
import { loadPayerAccount, PAYER_ID_ENV } from './account.ts'
import {
  AGENT_NAME_ENV,
  grantReaderFrom,
  policyKeyHexFrom,
  quoterFrom,
  receiptTopic,
  recordsDirOf,
  requestFeedPoster,
  requestTopic,
  setting,
  signerFrom,
  topicReaderFrom,
} from './cli-context.ts'
import { assertTestnet, configured, type ToolsContext } from './cli-support.ts'
import { defaultDonationsPath, readDonations } from './donations.ts'
import { donorStanding } from './donor-standing.ts'
import { ToolsError } from './errors.ts'
import { type FundInput, fundGrant } from './fund-grant.ts'
import { POLICY_KEY_ENV, parsePolicyPublicKey } from './grant-account.ts'
import { type GrantCallInput, grantCall, payableProvider } from './grant-call.ts'
import { defaultGrantKeysDir } from './grant-keys.ts'
import { waitForFunding } from './grant-status.ts'
import { hederaSubmitter } from './hedera-post.ts'
import { describeRequest, findRequest, listRequests } from './list-requests.ts'
import { loadMandate, MANDATE_ENV } from './mandate.ts'
import { nameResolverFrom } from './names.ts'
import { openGrant } from './open-grant.ts'
import { paidCall } from './paid-call.ts'
import { type PaymentSigner, singleKeyPaymentSigner } from './payer.ts'
import { type PostRequestInput, postRequest } from './post-request.ts'
import { livePrice } from './price-probe.ts'
import { quoteProvider } from './quote.ts'
import { checkReceipt, postResult, type ResultInput } from './results.ts'
import { verifyRequest } from './verify-request.ts'

export type { ToolsContext } from './cli-support.ts'

function verifyDepsFrom(context: ToolsContext) {
  return {
    resolve: nameResolverFrom(context.env),
    quote: quoterFrom(context),
    fetch: context.fetch,
    policyKeyHex: policyKeyHexFrom(context.env),
  }
}

function donationsPathOf(context: ToolsContext): string {
  return defaultDonationsPath(context.env)
}

export async function priceOf(context: ToolsContext, provider: string, model: string) {
  assertTestnet(context.env)
  return livePrice(provider, model, {
    resolve: nameResolverFrom(context.env),
    quote: quoterFrom(context),
  })
}

export async function openGrantFor(context: ToolsContext) {
  assertTestnet(context.env)
  return openGrant({
    signer: signerFrom(context),
    keysDir: defaultGrantKeysDir(context.env),
    labAccountId: setting(context.env, PAYER_ID_ENV),
    policyKeyHex: policyKeyHexFrom(context.env),
    fetch: context.fetch,
  })
}

export async function postRequestFor(context: ToolsContext, input: PostRequestInput) {
  assertTestnet(context.env)
  return postRequest(input, {
    keysDir: defaultGrantKeysDir(context.env),
    labName: setting(context.env, AGENT_NAME_ENV),
    resolve: nameResolverFrom(context.env),
    quote: quoterFrom(context),
    post: await requestFeedPoster(context),
  })
}

export async function grantStatusFor(context: ToolsContext, grantId: string) {
  assertTestnet(context.env)
  return signerFrom(context).grant(grantId)
}

export async function waitForFundingFor(
  context: ToolsContext,
  grantId: string,
  timeoutMs: number,
  pollMs?: number,
) {
  assertTestnet(context.env)
  return waitForFunding(grantId, { ...grantReaderFrom(context), timeoutMs, pollMs })
}

export async function grantCallFor(context: ToolsContext, input: GrantCallInput) {
  assertTestnet(context.env)
  return grantCall(input, {
    signer: signerFrom(context),
    keysDir: defaultGrantKeysDir(context.env),
    resolve: nameResolverFrom(context.env),
    policyKey: parsePolicyPublicKey(configured(context.env, POLICY_KEY_ENV)),
    recordsDir: recordsDirOf(context.env),
    fetch: context.fetch,
  })
}

export async function postResultFor(context: ToolsContext, input: ResultInput) {
  assertTestnet(context.env)
  return postResult(input, {
    keysDir: defaultGrantKeysDir(context.env),
    post: await requestFeedPoster(context),
  })
}

export async function checkReceiptFor(context: ToolsContext, transactionId: string, after = 0) {
  assertTestnet(context.env)
  return checkReceipt(transactionId, {
    recordsDir: recordsDirOf(context.env),
    readReceipts: topicReaderFrom(context, receiptTopic(context.env)),
    fromSequence: after + 1,
  })
}

export async function listRequestsFor(context: ToolsContext, after = 0) {
  assertTestnet(context.env)
  return listRequests(after, {
    readFeed: topicReaderFrom(context, requestTopic(context.env)),
    ...grantReaderFrom(context),
  })
}

export async function verifyRequestFor(context: ToolsContext, grantId: string) {
  assertTestnet(context.env)
  const entry = await findRequest(grantId, topicReaderFrom(context, requestTopic(context.env)))
  const verification = await verifyRequest(
    { sequenceNumber: entry.sequenceNumber, payer: entry.payer, request: entry.message },
    {
      ...verifyDepsFrom(context),
      mandate: await loadMandate(configured(context.env, MANDATE_ENV)),
      donations: await readDonations(donationsPathOf(context)),
    },
  )
  return { listed: await describeRequest(entry, grantReaderFrom(context)), verification }
}

export async function fundGrantFor(context: ToolsContext, input: FundInput) {
  assertTestnet(context.env)
  const donor = await loadPayerAccount(context.env, { fetch: context.fetch })
  return fundGrant(input, {
    ...verifyDepsFrom(context),
    ...grantReaderFrom(context),
    mandate: await loadMandate(configured(context.env, MANDATE_ENV)),
    donor,
    donorName: setting(context.env, AGENT_NAME_ENV),
    readFeed: topicReaderFrom(context, requestTopic(context.env)),
    submit: context.submit ?? hederaSubmitter(donor),
    post: await requestFeedPoster(context),
    donationsPath: donationsPathOf(context),
  })
}

export async function donorStandingFor(context: ToolsContext) {
  return donorStanding(
    await loadMandate(configured(context.env, MANDATE_ENV)),
    await readDonations(donationsPathOf(context)),
  )
}

function payingOnlyTo(account: string, inner: PaymentSigner): PaymentSigner {
  return {
    async signPayment(quote) {
      if (quote.payTo !== account) {
        throw new ToolsError(
          'quote_invalid',
          `the provider quotes payment to ${quote.payTo}, but its name resolves to ${account}`,
        )
      }
      return inner.signPayment(quote)
    },
  }
}

export async function namedQuoteFor(
  context: ToolsContext,
  providerName: string,
  request: InferenceRequest,
) {
  assertTestnet(context.env)
  const provider = await payableProvider(providerName, nameResolverFrom(context.env))
  const quote = await quoteProvider(provider.endpoint, request, { fetch: context.fetch })
  if (quote.payTo !== provider.account) {
    throw new ToolsError(
      'quote_invalid',
      `${providerName} quotes payment to ${quote.payTo}, but resolves to ${provider.account}`,
    )
  }
  return quote
}

export async function namedCallFor(
  context: ToolsContext,
  providerName: string,
  request: InferenceRequest,
  maxAmount: bigint,
) {
  assertTestnet(context.env)
  const provider = await payableProvider(providerName, nameResolverFrom(context.env))
  const account = await loadPayerAccount(context.env, { fetch: context.fetch })
  return paidCall(
    provider.endpoint,
    request,
    payingOnlyTo(provider.account, singleKeyPaymentSigner(account)),
    { maxAmount, fetch: context.fetch, recordsDir: recordsDirOf(context.env) },
  )
}
