// Wallet contract shared by the provider, the drivers and the screens. The heavy wallet stack
// (Reown AppKit, hedera-wallet-connect, @hiero-ledger/sdk) lives behind `WalletDriver` and loads
// only through a dynamic import, so nothing here may import it.

import type { ExecutedTransaction, TransactionIntent } from './intents'

/** The only network the platform connects to. CAIP-2 form, as HIP-820 wallets expect. */
export const HEDERA_NETWORK = 'hedera:testnet'
export type HederaNetwork = typeof HEDERA_NETWORK

export type WalletStatus = 'idle' | 'connecting' | 'connected' | 'error'

/** `live`: real wallets through Reown. `mock`: VITE_MOCKS=1, a fake wallet. `unconfigured`: no Reown project ID. */
export type WalletAvailability = 'live' | 'mock' | 'unconfigured'

/** HIP-820 `hedera_signMessage` result: a base64-encoded protobuf SignatureMap. */
export type SignedMessage = { signatureMap: string }

export interface Wallet {
  availability: WalletAvailability
  status: WalletStatus
  /** Hedera account ID (`0.0.x`) while connected. */
  accountId: string | null
  network: HederaNetwork
  /** Short, user-facing reason when `status` is `error`. */
  error: string | null
  connect(): Promise<void>
  disconnect(): Promise<void>
  /** Asks the wallet to sign `text` with hedera_signMessage (HIP-820). Throws when not connected or refused. */
  signMessage(text: string): Promise<SignedMessage>
  /**
   * Asks the wallet to sign and submit a transaction paid by the connected account
   * (hedera_signAndExecuteTransaction). Show `describeIntent` first. Throws when refused.
   */
  execute(intent: TransactionIntent): Promise<ExecutedTransaction>
  /** Starts loading the wallet code in the background (apply screens call it on arrival). */
  preload(): void
}

/** What a wallet implementation provides. Loaded lazily; see WalletProvider. */
export interface WalletDriver {
  /** Resolves with the account of a session the library restored from storage, or null. */
  restore(): Promise<string | null>
  /** Opens the wallet picker. Resolves with the account, or null when the user closed it. */
  connect(): Promise<string | null>
  disconnect(): Promise<void>
  signMessage(accountId: string, text: string): Promise<SignedMessage>
  execute(accountId: string, intent: TransactionIntent): Promise<ExecutedTransaction>
  /** Called when the wallet side changes or ends the session (null). Returns an unsubscribe. */
  onAccountChange(listener: (accountId: string | null) => void): () => void
}

/** `hedera:testnet:0.0.123`, `0.0.123` → `0.0.123`; anything else → null. */
export function toAccountId(address: string | null | undefined): string | null {
  const match = address?.match(/(?:^|:)(\d+\.\d+\.\d+)$/)
  return match?.[1] ?? null
}
