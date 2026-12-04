import type { GrantRequest, GrantResult, InferenceRequest } from '@probono/shared'
import {
  checkReceiptFor,
  type DonorStanding,
  donorStandingFor,
  type Funded,
  type FundInput,
  type FundingWait,
  fundGrantFor,
  type GrantCallInput,
  type GrantCallResult,
  type GrantView,
  grantCallFor,
  grantStatusFor,
  type ListedRequest,
  type Listing,
  type LivePrice,
  listRequestsFor,
  namedCallFor,
  namedQuoteFor,
  type OpenedGrant,
  openGrantFor,
  type PaidCallResult,
  type PostRequestInput,
  type Published,
  postRequestFor,
  postResultFor,
  priceOf,
  type Quote,
  type ReceiptCheck,
  type ResultInput,
  readUsdcBalance,
  type ToolsContext,
  ToolsError,
  type Verification,
  verifyRequestFor,
  waitForFundingFor,
} from '@probono/tools'

export type Backend = {
  priceOf(provider: string, model: string): Promise<LivePrice>
  openGrant(): Promise<OpenedGrant>
  postRequest(input: PostRequestInput): Promise<Published<GrantRequest>>
  grantStatus(grantId: string): Promise<GrantView>
  waitForFunding(grantId: string, timeoutMs: number): Promise<FundingWait>
  grantCall(input: GrantCallInput): Promise<GrantCallResult>
  postResult(input: ResultInput): Promise<Published<GrantResult>>
  checkReceipt(transactionId: string, after: number): Promise<ReceiptCheck>
  listRequests(after: number): Promise<Listing>
  verifyRequest(grantId: string): Promise<{ listed: ListedRequest; verification: Verification }>
  fundGrant(input: FundInput): Promise<Funded>
  donorStanding(): Promise<DonorStanding>
  namedQuote(provider: string, request: InferenceRequest): Promise<Quote>
  namedCall(provider: string, request: InferenceRequest, maxAmount: bigint): Promise<PaidCallResult>
  usdcBalance(): Promise<bigint>
}

export function liveBackend(context: ToolsContext): Backend {
  const bound =
    <A extends unknown[], R>(operation: (context: ToolsContext, ...args: A) => R) =>
    (...args: A) =>
      operation(context, ...args)
  return {
    priceOf: bound(priceOf),
    openGrant: bound(openGrantFor),
    postRequest: bound(postRequestFor),
    grantStatus: bound(grantStatusFor),
    waitForFunding: bound(waitForFundingFor),
    grantCall: bound(grantCallFor),
    postResult: bound(postResultFor),
    checkReceipt: bound(checkReceiptFor),
    listRequests: bound(listRequestsFor),
    verifyRequest: bound(verifyRequestFor),
    fundGrant: bound(fundGrantFor),
    donorStanding: bound(donorStandingFor),
    namedQuote: bound(namedQuoteFor),
    namedCall: bound(namedCallFor),
    usdcBalance: async () => {
      const account = context.env.AGENT_ACCOUNT_ID?.trim()
      if (!account) throw new ToolsError('payer_invalid', 'AGENT_ACCOUNT_ID is not set')
      return readUsdcBalance(account, { fetch: context.fetch })
    },
  }
}
