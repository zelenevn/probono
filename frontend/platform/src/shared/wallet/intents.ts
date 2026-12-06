// Transactions the platform asks a wallet to sign and submit, as plain data. The screens build
// an intent, show `describeIntent` to the person, and only then hand it to the wallet. The wallet
// driver turns it into a Hedera SDK transaction inside the lazy wallet chunk, so nothing here
// imports the SDK. Amounts are strings of smallest units (tinybars, token base units).

export type TransferIntent = {
  kind: 'transfer'
  /** The account the money leaves. The wallet's own account, or an agent account whose key includes the wallet's key. */
  from: string
  to: string
  /** HBAR to move, in tinybars. */
  tinybars?: string
  /** A token to move, in its base units. */
  token?: { tokenId: string; amount: string; symbol: string; decimals: number }
  memo?: string
}

export type TopicMessageIntent = {
  kind: 'topicMessage'
  topicId: string
  /** The exact message bytes (canonical JSON for Probono messages). At most 1024. */
  message: Uint8Array
  /** What the message is, for the confirmation, e.g. `grant.request for grant-…`. */
  label: string
}

export type ContractCallIntent = {
  kind: 'contractCall'
  contractId: string
  gas: number
  /** HBAR attached to the call, in tinybars. */
  payableTinybars: string
  /** ABI-encoded call data, 0x-prefixed. */
  data: `0x${string}`
  /** What the call does, for the confirmation, e.g. `Swap 10 HBAR for at least 0.42 USDC`. */
  label: string
}

export type KeyUpdateIntent = {
  kind: 'keyUpdate'
  accountId: string
  /** The new key: a public key in the SDK's string form (DER or raw hex). */
  publicKey: string
  label: string
}

/** A public key as raw hex: ED25519 (64 hex) or compressed ECDSA secp256k1 (66 hex). */
export type PublicKeyHex = {
  type: 'ED25519' | 'ECDSA_SECP256K1'
  hex: string
  /** Whose key this is, shown on the confirm card ("Agent", "Your wallet"). */
  label?: string
}

export type AccountCreateIntent = {
  kind: 'accountCreate'
  /** The new account's key: a list of these keys of which `threshold` must sign. */
  keys: PublicKeyHex[]
  threshold: number
  /** HBAR moved from the wallet to the new account, in tinybars. */
  initialTinybars: string
  /** Token association slots the account starts with (1: it can receive USDC). */
  maxAutoAssociations: number
  /** The account memo, at most 100 bytes. */
  accountMemo: string
  /** Who the account is for, for the confirmation, e.g. `Agent account for a lab`. */
  label: string
}

export type TransactionIntent =
  | TransferIntent
  | TopicMessageIntent
  | ContractCallIntent
  | KeyUpdateIntent
  | AccountCreateIntent

/**
 * What the wallet answered: the transaction ID in Mirror Node form (`0.0.x-sss-nnn`), and the
 * entity the transaction created (the new account for `accountCreate`), from its Mirror Node record.
 */
export type ExecutedTransaction = { transactionId: string; entityId?: string | null }

export const MAX_TOPIC_MESSAGE_BYTES = 1024

const units = (value: string, decimals: number) => {
  const raw = BigInt(value)
  const scale = 10n ** BigInt(decimals)
  const whole = raw / scale
  const fraction = (raw % scale).toString().padStart(decimals, '0').replace(/0+$/, '')
  return fraction ? `${whole}.${fraction}` : whole.toString()
}

export const formatHbar = (tinybars: string) => `${units(tinybars, 8)} HBAR`

/** Rows for the confirmation shown before the wallet opens. */
export function describeIntent(intent: TransactionIntent): {
  title: string
  rows: Array<[label: string, value: string]>
} {
  switch (intent.kind) {
    case 'transfer': {
      const rows: Array<[string, string]> = [
        ['From', intent.from],
        ['To', intent.to],
      ]
      if (intent.token) {
        rows.push([
          'Amount',
          `${units(intent.token.amount, intent.token.decimals)} ${intent.token.symbol}`,
        ])
      }
      if (intent.tinybars && intent.tinybars !== '0')
        rows.push(['HBAR', formatHbar(intent.tinybars)])
      if (intent.memo) rows.push(['Memo', intent.memo])
      return { title: 'Transfer', rows }
    }
    case 'topicMessage':
      return {
        title: 'Publish a message on Hedera',
        rows: [
          ['Message', intent.label],
          ['Topic', intent.topicId],
          ['Size', `${intent.message.length} bytes`],
        ],
      }
    case 'contractCall':
      return {
        title: 'Contract call',
        rows: [
          ['Action', intent.label],
          ['Contract', intent.contractId],
          ['HBAR attached', formatHbar(intent.payableTinybars)],
          ['Gas limit', intent.gas.toLocaleString('en-US')],
        ],
      }
    case 'keyUpdate':
      return {
        title: 'Change an account key',
        rows: [
          ['Account', intent.accountId],
          ['Action', intent.label],
        ],
      }
    case 'accountCreate':
      return {
        title: 'Create an account',
        rows: [
          ['For', intent.label],
          [
            'Key',
            `${intent.threshold === 1 && intent.keys.length > 1 ? 'Any one of' : `${intent.threshold} of ${intent.keys.length}:`} ${intent.keys.map((k) => (k.label ? `${k.label} (${k.type} ${k.hex.slice(0, 8)}…)` : `${k.type} ${k.hex.slice(0, 8)}…`)).join(', ')}`,
          ],
          ['Starting balance', formatHbar(intent.initialTinybars)],
          ['Memo', intent.accountMemo],
        ],
      }
  }
}

/** Throws a person-readable error when the intent cannot be sent as is. */
export function assertIntent(intent: TransactionIntent): void {
  if (intent.kind === 'topicMessage' && intent.message.length > MAX_TOPIC_MESSAGE_BYTES) {
    throw new Error(`The message is ${intent.message.length} bytes; Hedera takes at most 1024.`)
  }
  if (
    intent.kind === 'transfer' &&
    !intent.token &&
    (!intent.tinybars || intent.tinybars === '0')
  ) {
    throw new Error('Nothing to transfer.')
  }
  if (
    intent.kind === 'transfer' &&
    intent.memo &&
    new TextEncoder().encode(intent.memo).length > 100
  ) {
    throw new Error('The memo is longer than 100 bytes.')
  }
  if (intent.kind === 'accountCreate') {
    if (new TextEncoder().encode(intent.accountMemo).length > 100)
      throw new Error('The account memo is longer than 100 bytes.')
    if (intent.threshold < 1 || intent.threshold > intent.keys.length)
      throw new Error('The key threshold does not fit the keys.')
    for (const key of intent.keys) {
      const ok =
        key.type === 'ED25519'
          ? /^[0-9a-f]{64}$/.test(key.hex)
          : /^0[23][0-9a-f]{64}$/.test(key.hex)
      if (!ok) throw new Error(`A key of the new account is not a valid ${key.type} public key.`)
    }
  }
}
