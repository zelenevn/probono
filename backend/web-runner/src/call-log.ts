export const CALLS_PER_MINUTE = 30
export const MINUTE_MS = 60_000
export const CALL_LEASE_MS = 15 * MINUTE_MS

export type ReceiptState = {
  status: 'matched' | 'mismatched' | 'missing' | 'unreadable' | 'unchecked'
  sequenceNumber: number | null
  mismatches: string[]
  reason?: string
  detail?: string
}

export type KeptCall = {
  callId: string
  providerName: string
  model: string
  prompt: string
  answer: string | null
  amount: string
  transactionId: string
  outcome: string
  receipt: ReceiptState
  createdAt: string
  receiptFrom?: number
  reqHash?: string | null
  resHash?: string | null
  amountBasis?: AmountBasis
}

export type AmountBasis = 'confirmed' | 'quoted' | 'unknown'

export type CallLog = {
  list(grantId: string): Promise<KeptCall[]>
  start(grantId: string, call: KeptCall): Promise<void>
  signed(grantId: string, callId: string, transactionId: string): Promise<void>
  forget(grantId: string, callId: string): Promise<void>
  append(grantId: string, call: KeptCall): Promise<void>
  replace(grantId: string, callId: string, call: KeptCall): Promise<void>
}

export type Entered = { entered: true; leave(): Promise<void> }

export type Refused = { entered: false; reason: 'busy' | 'too_many' }

export type CallGate = {
  enter(grantId: string, at: number): Promise<Entered | Refused>
}
