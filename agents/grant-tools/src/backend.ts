import type { GrantRequest, GrantResult, InferenceRequest } from '@probono/shared'
import {
  type ApplicationInput,
  type ApplicationSummary,
  type AppliedServing,
  advancePairing,
  applicationsFor,
  applyFor,
  applyServingFor,
  type ConnectionRole,
  checkReceiptFor,
  type DonorStanding,
  donorStandingFor,
  type Executed,
  executeSwapFor,
  type Funded,
  type FundInput,
  type FundingWait,
  fundGrantFor,
  type GrantCallInput,
  type GrantCallResult,
  type GrantLedger,
  type GrantView,
  grantCallFor,
  grantLedgerFor,
  grantStatusFor,
  type ListedRequest,
  type Listing,
  type LivePrice,
  listRequestsFor,
  type MarketSnapshot,
  marketSnapshotFor,
  type NodeCapacityReport,
  namedCallFor,
  namedQuoteFor,
  nodeCapacityFor,
  type OpenedGrant,
  openGrantFor,
  type PaidCallResult,
  type PairingState,
  type PostRequestInput,
  type Proposal,
  type Proposed,
  type ProposedServing,
  type ProviderEarnings,
  type Published,
  postRequestFor,
  postResultFor,
  priceOf,
  proposeServingFor,
  proposeSwapFor,
  providerEarningsFor,
  type Quote,
  type ReceiptCheck,
  type ResultInput,
  readUsdcBalance,
  type ServingHint,
  type ServingStatus,
  type Started,
  servingStatusFor,
  startPairing,
  type ToolsContext,
  ToolsError,
  type TreasuryQuote,
  treasuryQuoteFor,
  type Uploaded,
  type UploadKind,
  uploadFor,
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
  treasuryQuote(amount: bigint | null): Promise<TreasuryQuote>
  proposeSwap(proposal: Proposal): Promise<Proposed>
  executeSwap(decisionId: string, reserve: (tinybar: bigint) => void): Promise<Executed>
  grantLedger(grantId: string): Promise<GrantLedger>
  apply(input: ApplicationInput): Promise<AppliedName>
  upload(kind: UploadKind, grantId: string, bytes: Uint8Array): Promise<Uploaded>
  applications(id?: string): Promise<{ account: string; applications: ApplicationSummary[] }>
  startPairing(role: ConnectionRole): Promise<Started>
  pairingStatus(role: ConnectionRole): Promise<PairingState>
  marketSnapshot(): Promise<MarketSnapshot>
  nodeCapacity(): Promise<NodeCapacityReport>
  proposeServing(hints: ServingHint[]): Promise<ProposedServing>
  servingStatus(): Promise<ServingStatus>
  applyServing(decisionId: string): Promise<AppliedServing>
  providerEarnings(sinceHours: number): Promise<ProviderEarnings>
}

export type AppliedName = {
  id: string
  status: string
  ensName: string
  applicantAccount: string
  agentAccount: string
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
    treasuryQuote: bound(treasuryQuoteFor),
    proposeSwap: bound(proposeSwapFor),
    executeSwap: bound(executeSwapFor),
    grantLedger: bound(grantLedgerFor),
    apply: bound(applyFor),
    upload: bound(uploadFor),
    applications: bound(applicationsFor),
    marketSnapshot: bound(marketSnapshotFor),
    nodeCapacity: bound(nodeCapacityFor),
    proposeServing: bound(proposeServingFor),
    servingStatus: bound(servingStatusFor),
    applyServing: bound(applyServingFor),
    providerEarnings: bound(providerEarningsFor),
    startPairing: (role) =>
      startPairing(context.env, role, { replace: false, reuse: true }, { fetch: context.fetch }),
    pairingStatus: (role) => advancePairing(context.env, role, { fetch: context.fetch }),
    usdcBalance: async () => {
      const account = context.env.AGENT_ACCOUNT_ID?.trim()
      if (!account) throw new ToolsError('payer_invalid', 'AGENT_ACCOUNT_ID is not set')
      return readUsdcBalance(account, { fetch: context.fetch })
    },
  }
}
