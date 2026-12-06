import { existsSync } from 'node:fs'
import { totalmem } from 'node:os'
import { join } from 'node:path'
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
  signerUrlOf,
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
import { readGrantLedger } from './grant-ledger.ts'
import { waitForFunding } from './grant-status.ts'
import { hederaPoster, hederaSubmitter } from './hedera-post.ts'
import { describeRequest, findRequest, listRequests } from './list-requests.ts'
import { loadMandate, MANDATE_ENV } from './mandate.ts'
import { MIRROR_TRIES, type MirrorOptions, sharingReads, type TopicReader } from './mirror.ts'
import { describeNames, nameListerFrom, nameResolverFrom, nameSourceFrom } from './names.ts'
import { DEFAULT_OLLAMA_URL, OLLAMA_URL_ENV, ollamaClient } from './ollama.ts'
import { openGrant } from './open-grant.ts'
import { paidCall } from './paid-call.ts'
import { type PaymentSigner, singleKeyPaymentSigner } from './payer.ts'
import {
  type ApplicationInput,
  applicationName,
  buildAgentApplication,
  PLATFORM_URL_ENV,
  type PlatformClient,
  platformClient,
  type UploadKind,
} from './platform.ts'
import { type PostRequestInput, postRequest } from './post-request.ts'
import { livePrice } from './price-probe.ts'
import { applyServing, dockerCompose, NODE_DIR_ENV } from './provider-apply.ts'
import { providerEarnings } from './provider-earnings.ts'
import {
  DEFAULT_INDEXER_URL,
  gatewayModels,
  gatewayQuote,
  INDEXER_URL_ENV,
  indexerClient,
  type ServingHint,
} from './provider-market.ts'
import { loadCatalog, loadProviderPolicy, PROVIDER_POLICY_ENV } from './provider-policy.ts'
import {
  type ProviderDeps,
  planServing,
  proposeServing,
  readCapacity,
  readMarket,
  servingStatus,
} from './provider-serving.ts'
import { benchmarksPathOf, providerDirOf } from './provider-store.ts'
import { quoteProvider } from './quote.ts'
import { checkReceipt, postResult, type ResultInput } from './results.ts'
import { type LabSigner, SIGNER_TOKEN_ENV } from './signer-client.ts'
import { defaultSwapsPath } from './swap-record.ts'
import {
  executeSwap,
  mirrorLedger,
  type Proposal,
  proposeSwap,
  type TreasuryDeps,
  treasuryQuote,
} from './treasury.ts'
import { type FundableRequest, loadTreasuryPolicy, TREASURY_POLICY_ENV } from './treasury-policy.ts'
import { verifyRequest } from './verify-request.ts'

export type { ToolsContext } from './cli-support.ts'

function testnetOnly<A extends unknown[], R>(
  operation: (context: ToolsContext, ...args: A) => Promise<R>,
) {
  return async (context: ToolsContext, ...args: A): Promise<R> => {
    assertTestnet(context.env)
    return operation(context, ...args)
  }
}

function verifyDepsFrom(context: ToolsContext) {
  return {
    resolve: nameResolverFrom(context.env),
    quote: quoterFrom(context),
    fetch: context.fetch,
    policyKeyHex: policyKeyHexFrom(context.env),
  }
}

function mandateFrom(context: ToolsContext) {
  return loadMandate(configured(context.env, MANDATE_ENV))
}

function donationsFrom(context: ToolsContext) {
  return readDonations(defaultDonationsPath(context.env))
}

function assertPaysTo(providerName: string, account: string, payTo: string): void {
  if (payTo !== account) {
    throw new ToolsError(
      'quote_invalid',
      `${providerName} quotes payment to ${payTo}, but its name resolves to ${account}`,
    )
  }
}

export function platformFrom(context: ToolsContext): PlatformClient {
  if (context.platform) return context.platform
  return platformClient({ url: setting(context.env, PLATFORM_URL_ENV), fetch: context.fetch })
}

export const applyFor = testnetOnly(async (context, input: ApplicationInput) => {
  const platform = platformFrom(context)
  const applicant = await loadPayerAccount(context.env, { fetch: context.fetch })
  const body = buildAgentApplication(input, applicant)
  const submitted = await platform.submitApplication(body)
  return {
    ...submitted,
    ensName: applicationName(input.role, input.label),
    applicantAccount: body.application.applicantAccount,
    agentAccount: body.application.agentAccount,
  }
})

export const uploadFor = testnetOnly(
  async (context, kind: UploadKind, grantId: string, bytes: Uint8Array) => {
    const platform = platformFrom(context)
    const uploader = await loadPayerAccount(context.env, { fetch: context.fetch })
    return platform.upload(kind, grantId, bytes, uploader)
  },
)

export const applicationsFor = testnetOnly(async (context, id?: string) => {
  const platform = platformFrom(context)
  const account = setting(context.env, PAYER_ID_ENV)
  const applications = await platform.listApplications(account)
  return {
    account,
    applications: id === undefined ? applications : applications.filter((entry) => entry.id === id),
  }
})

export const priceOf = testnetOnly(async (context, provider: string, model: string) =>
  livePrice(provider, model, {
    resolve: nameResolverFrom(context.env),
    quote: quoterFrom(context),
  }),
)

async function labSignerFrom(context: ToolsContext): Promise<LabSigner | undefined> {
  if (configured(context.env, SIGNER_TOKEN_ENV)) return undefined
  const labName = setting(context.env, AGENT_NAME_ENV)
  const { privateKey } = await loadPayerAccount(context.env, { fetch: context.fetch })
  return {
    labName,
    publicKey: privateKey.publicKey.toStringRaw(),
    sign: (bytes) => privateKey.sign(bytes),
  }
}

export const openGrantFor = testnetOnly(async (context) => {
  const policyKeyHex = policyKeyHexFrom(context.env)
  const lab = await labSignerFrom(context)
  return openGrant({
    signer: signerFrom(context),
    keysDir: defaultGrantKeysDir(context.env),
    labAccountId: setting(context.env, PAYER_ID_ENV),
    policyKeyHex,
    ...(lab ? { lab } : {}),
    fetch: context.fetch,
  })
})

export const postRequestFor = testnetOnly(async (context, input: PostRequestInput) =>
  postRequest(input, {
    keysDir: defaultGrantKeysDir(context.env),
    labName: setting(context.env, AGENT_NAME_ENV),
    resolve: nameResolverFrom(context.env),
    quote: quoterFrom(context),
    post: await requestFeedPoster(context),
  }),
)

export const grantStatusFor = testnetOnly(async (context, grantId: string) =>
  signerFrom(context).grant(grantId),
)

export const grantLedgerFor = testnetOnly(async (context, grantId: string) =>
  readGrantLedger(signerUrlOf(context.env), grantId, { fetch: context.fetch }),
)

export const waitForFundingFor = testnetOnly(
  async (context, grantId: string, timeoutMs: number, pollMs?: number) =>
    waitForFunding(grantId, { ...grantReaderFrom(context), timeoutMs, pollMs }),
)

export const grantCallFor = testnetOnly(async (context, input: GrantCallInput) =>
  grantCall(input, {
    signer: signerFrom(context),
    keysDir: defaultGrantKeysDir(context.env),
    resolve: nameResolverFrom(context.env),
    policyKey: parsePolicyPublicKey(configured(context.env, POLICY_KEY_ENV)),
    recordsDir: recordsDirOf(context.env),
    fetch: context.fetch,
  }),
)

export const postResultFor = testnetOnly(async (context, input: ResultInput) =>
  postResult(input, {
    keysDir: defaultGrantKeysDir(context.env),
    post: await requestFeedPoster(context),
  }),
)

export const checkReceiptFor = testnetOnly(
  async (context, transactionId: string, after: number = 0) =>
    checkReceipt(transactionId, {
      recordsDir: recordsDirOf(context.env),
      readReceipts: topicReaderFrom(context, receiptTopic(context.env)),
      fromSequence: after + 1,
    }),
)

export const listRequestsFor = testnetOnly(async (context, after: number = 0) =>
  listRequests(after, {
    readFeed: topicReaderFrom(context, requestTopic(context.env)),
    ...grantReaderFrom(context),
  }),
)

export const verifyRequestFor = testnetOnly(async (context, grantId: string) => {
  const entry = await findRequest(grantId, topicReaderFrom(context, requestTopic(context.env)))
  const verification = await verifyRequest(
    { sequenceNumber: entry.sequenceNumber, payer: entry.payer, request: entry.message },
    {
      ...verifyDepsFrom(context),
      mandate: await mandateFrom(context),
      donations: await donationsFrom(context),
    },
  )
  return { listed: await describeRequest(entry, grantReaderFrom(context)), verification }
})

export const fundGrantFor = testnetOnly(async (context, input: FundInput) => {
  const donor = await loadPayerAccount(context.env, { fetch: context.fetch })
  return fundGrant(input, {
    ...verifyDepsFrom(context),
    ...grantReaderFrom(context),
    mandate: await mandateFrom(context),
    donor,
    donorName: setting(context.env, AGENT_NAME_ENV),
    readFeed: topicReaderFrom(context, requestTopic(context.env)),
    submit: context.submit ?? hederaSubmitter(donor),
    post: await requestFeedPoster(context),
    donationsPath: defaultDonationsPath(context.env),
  })
})

export const donorStandingFor = testnetOnly(async (context) =>
  donorStanding(await mandateFrom(context), await donationsFrom(context)),
)

function payingOnlyTo(providerName: string, account: string, inner: PaymentSigner): PaymentSigner {
  return {
    async signPayment(quote) {
      assertPaysTo(providerName, account, quote.payTo)
      return inner.signPayment(quote)
    },
  }
}

export const namedQuoteFor = testnetOnly(
  async (context, providerName: string, request: InferenceRequest) => {
    const provider = await payableProvider(providerName, nameResolverFrom(context.env))
    const quote = await quoteProvider(provider.endpoint, request, { fetch: context.fetch })
    assertPaysTo(providerName, provider.account, quote.payTo)
    return quote
  },
)

export const namedCallFor = testnetOnly(
  async (context, providerName: string, request: InferenceRequest, maxAmount: bigint) => {
    const provider = await payableProvider(providerName, nameResolverFrom(context.env))
    const account = await loadPayerAccount(context.env, { fetch: context.fetch })
    return paidCall(
      provider.endpoint,
      request,
      payingOnlyTo(providerName, provider.account, singleKeyPaymentSigner(account)),
      { maxAmount, fetch: context.fetch, recordsDir: recordsDirOf(context.env) },
    )
  },
)

async function fundableRequests(
  context: ToolsContext,
  nowSeconds: number,
  readFeed: TopicReader,
  reads: MirrorOptions,
): Promise<FundableRequest[]> {
  const listing = await listRequests(0, { readFeed, ...grantReaderFrom(context) })
  const mandate = await mandateFrom(context)
  const donations = await donationsFrom(context)
  const open = listing.requests.filter((item) => item.gap > 0n && item.request.fundBy > nowSeconds)
  const fundable: FundableRequest[] = []
  for (const item of open) {
    const verification = await verifyRequest(
      { sequenceNumber: item.sequenceNumber, payer: item.payer, request: item.request },
      { ...verifyDepsFrom(context), ...reads, mandate, donations },
    )
    fundable.push({
      grantId: item.request.grantId,
      gap: item.gap,
      allowed: verification.allowed,
      fundBy: item.request.fundBy,
      passed: verification.passed,
    })
  }
  return fundable
}

async function treasuryDepsFrom(context: ToolsContext): Promise<TreasuryDeps> {
  const reads: MirrorOptions = { fetch: context.fetch, mirrorTries: MIRROR_TRIES }
  const donor = await loadPayerAccount(context.env, reads)
  const topicId = requestTopic(context.env)
  const readFeed = sharingReads(topicReaderFrom(context, topicId, reads))
  return {
    donor,
    donorName: setting(context.env, AGENT_NAME_ENV),
    policy: await loadTreasuryPolicy(configured(context.env, TREASURY_POLICY_ENV)),
    fundable: (nowSeconds) => fundableRequests(context, nowSeconds, readFeed, reads),
    ledger: context.ledger ?? mirrorLedger(reads),
    readFeed,
    post: context.post ?? hederaPoster(donor, topicId),
    submit: context.submit ?? hederaSubmitter(donor),
    swapsPath: defaultSwapsPath(context.env),
  }
}

export const treasuryQuoteFor = testnetOnly(async (context, amount: bigint | null = null) =>
  treasuryQuote(await treasuryDepsFrom(context), amount),
)

export const proposeSwapFor = testnetOnly(async (context, proposal: Proposal) =>
  proposeSwap(proposal, await treasuryDepsFrom(context)),
)

export const executeSwapFor = testnetOnly(
  async (context, decisionId: string, reserve?: (tinybar: bigint) => void | Promise<void>) =>
    executeSwap({ decisionId, ...(reserve ? { reserve } : {}) }, await treasuryDepsFrom(context)),
)

export const PROVIDER_GATEWAY_URL_ENV = 'PROBONO_PROVIDER_GATEWAY_URL'
export const DEFAULT_PROVIDER_GATEWAY_URL = 'http://127.0.0.1:8093'

function indexerUrlOf(env: ToolsContext['env']): string {
  const url = configured(env, INDEXER_URL_ENV)
  if (url) return url
  if (nameSourceFrom(env).source === 'file') {
    throw new ToolsError(
      'config_invalid',
      `names are read from the stand-in file, so ${INDEXER_URL_ENV} must name the indexer of the same scratch topics; the public indexer would mix another market's demand with these names`,
    )
  }
  return DEFAULT_INDEXER_URL
}

export async function providerDepsFrom(context: ToolsContext): Promise<ProviderDeps> {
  const { env, fetch } = context
  const dir = providerDirOf(env)
  const indexer = indexerClient(indexerUrlOf(env), { fetch })
  const listNames = nameListerFrom(env)
  const ownName = configured(env, AGENT_NAME_ENV)
  const ownAccount = configured(env, PAYER_ID_ENV)
  return {
    policy: await loadProviderPolicy(configured(env, PROVIDER_POLICY_ENV)),
    catalog: await loadCatalog(),
    dir,
    now: Date.now,
    gatewayUrl: configured(env, PROVIDER_GATEWAY_URL_ENV) ?? DEFAULT_PROVIDER_GATEWAY_URL,
    market: {
      grants: () => indexer.grants(),
      receipts: () => indexer.receipts(),
      providers: () => listNames('providers'),
      namesSource: describeNames(nameSourceFrom(env)),
      indexerUrl: indexer.url,
      models: (endpoint) => gatewayModels(endpoint, { fetch }),
      quote: (endpoint, model, maxTokens) => gatewayQuote(endpoint, model, maxTokens, { fetch }),
      own: {
        ...(ownName ? { name: ownName } : {}),
        ...(ownAccount ? { account: ownAccount } : {}),
      },
      now: Date.now,
    },
    capacity: {
      ollama: ollamaClient(configured(env, OLLAMA_URL_ENV) ?? DEFAULT_OLLAMA_URL, { fetch }),
      cachePath: benchmarksPathOf(dir),
      now: Date.now,
      totalMemoryBytes: totalmem,
    },
  }
}

export const providerPlanFor = testnetOnly(async (context, hints: ServingHint[] = []) =>
  planServing(await providerDepsFrom(context), hints),
)

export const marketSnapshotFor = testnetOnly(async (context) =>
  readMarket(await providerDepsFrom(context)),
)

export const nodeCapacityFor = testnetOnly(async (context) =>
  readCapacity(await providerDepsFrom(context)),
)

export const proposeServingFor = testnetOnly(async (context, hints: ServingHint[] = []) =>
  proposeServing(await providerDepsFrom(context), hints),
)

export const servingStatusFor = testnetOnly(async (context) =>
  servingStatus(await providerDepsFrom(context)),
)

const COMPOSE_FILE = 'compose.yaml'

export const applyServingFor = testnetOnly(async (context, decisionId: string) => {
  const deps = await providerDepsFrom(context)
  const nodeDir = configured(context.env, NODE_DIR_ENV)
  if (!nodeDir) {
    throw new ToolsError(
      'config_invalid',
      `the provider node folder is not configured (${NODE_DIR_ENV})`,
    )
  }
  if (!context.compose && !existsSync(join(nodeDir, COMPOSE_FILE))) {
    throw new ToolsError(
      'config_invalid',
      `${NODE_DIR_ENV} names ${nodeDir}, which holds no ${COMPOSE_FILE}`,
    )
  }
  const providerName = configured(context.env, AGENT_NAME_ENV)
  return applyServing(decisionId, {
    ...deps,
    nodeDir,
    account: setting(context.env, PAYER_ID_ENV),
    ...(providerName ? { providerName } : {}),
    compose: context.compose ?? dockerCompose(nodeDir),
  })
})

export const providerEarningsFor = testnetOnly(async (context, sinceHours: number) => {
  const mirror: MirrorOptions = { fetch: context.fetch, mirrorTries: MIRROR_TRIES }
  const ledger = context.ledger ?? mirrorLedger(mirror)
  return providerEarnings(sinceHours, {
    account: setting(context.env, PAYER_ID_ENV),
    dir: providerDirOf(context.env),
    now: Date.now,
    mirror,
    exchangeRate: () => ledger.exchangeRate(),
    feePerCall: (await loadProviderPolicy(configured(context.env, PROVIDER_POLICY_ENV))).feePerCall,
  })
})
