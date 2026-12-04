import {
  checkReceiptFor,
  donorStandingFor,
  type FundInput,
  fundGrantFor,
  type GrantCallInput,
  grantCallFor,
  grantStatusFor,
  listRequestsFor,
  namedCallFor,
  namedQuoteFor,
  openGrantFor,
  type PostRequestInput,
  postRequestFor,
  postResultFor,
  priceOf,
  type ResultInput,
  readUsdcBalance,
  type ToolsContext,
  ToolsError,
  verifyRequestFor,
  waitForFundingFor,
} from '@probono/tools'

type InferenceRequest = Parameters<typeof namedQuoteFor>[2]

export function liveBackend(context: ToolsContext) {
  return {
    priceOf: (provider: string, model: string) => priceOf(context, provider, model),
    openGrant: () => openGrantFor(context),
    postRequest: (input: PostRequestInput) => postRequestFor(context, input),
    grantStatus: (grantId: string) => grantStatusFor(context, grantId),
    waitForFunding: (grantId: string, timeoutMs: number) =>
      waitForFundingFor(context, grantId, timeoutMs),
    grantCall: (input: GrantCallInput) => grantCallFor(context, input),
    postResult: (input: ResultInput) => postResultFor(context, input),
    checkReceipt: (transactionId: string, after: number) =>
      checkReceiptFor(context, transactionId, after),
    listRequests: (after: number) => listRequestsFor(context, after),
    verifyRequest: (grantId: string) => verifyRequestFor(context, grantId),
    fundGrant: (input: FundInput) => fundGrantFor(context, input),
    donorStanding: () => donorStandingFor(context),
    namedQuote: (provider: string, request: InferenceRequest) =>
      namedQuoteFor(context, provider, request),
    namedCall: (provider: string, request: InferenceRequest, maxAmount: bigint) =>
      namedCallFor(context, provider, request, maxAmount),
    usdcBalance: () => {
      const account = context.env.AGENT_ACCOUNT_ID?.trim()
      if (!account) throw new ToolsError('payer_invalid', 'AGENT_ACCOUNT_ID is not set')
      return readUsdcBalance(account, { fetch: context.fetch })
    },
  }
}

export type Backend = ReturnType<typeof liveBackend>
