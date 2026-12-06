import { sha256Hex } from '../../shared/canonical'
import type { AccountCreateIntent, PublicKeyHex } from '../../shared/wallet/intents'
import type { Pairing, PairingRole } from './api'

/**
 * The fingerprint the agent prints next to the link: the first 16 hex characters of the SHA-256
 * of the raw public key bytes, in four groups of four (`fingerprintOf` in the platform API).
 */
export async function fingerprintOf(publicKeyHex: string): Promise<string> {
  const bytes = Uint8Array.from(
    publicKeyHex.match(/../g)?.map((pair) => Number.parseInt(pair, 16)) ?? [],
  )
  const hex = await sha256Hex(bytes)
  return (hex.slice(0, 16).match(/.{4}/g) ?? []).join('-')
}

export const ROLE_NAMES: Record<PairingRole, string> = {
  lab: 'lab',
  donor: 'donor',
  provider: 'provider',
  buyer: 'buyer',
}

/** HBAR the new account starts with, by role; the person may pick 1 to 20. */
export const DEFAULT_HBAR: Record<PairingRole, number> = {
  lab: 3,
  donor: 12,
  provider: 3,
  buyer: 3,
}
export const MIN_HBAR = 1
export const MAX_HBAR = 20

/** What the starting HBAR pays for, in the person's words. */
export const HBAR_PURPOSE: Record<PairingRole, string> = {
  lab: 'It pays the agent’s network fees: publishing requests and results, uploads and calls.',
  donor:
    'It pays the agent’s network fees, and the HBAR it swaps for USDC to give to grants. Add more later if the agent should give more.',
  provider: 'It pays the agent’s network fees, such as answering requests and posting receipts.',
  buyer: 'It pays the agent’s network fees for buying model calls.',
}

/** Whole HBAR from the amount field, or the reason it cannot be used. */
export function parseHbar(text: string): { ok: true; hbar: number } | { ok: false; error: string } {
  const trimmed = text.trim()
  if (!/^\d+(\.\d{1,8})?$/.test(trimmed))
    return { ok: false, error: 'Enter an amount in HBAR, like 3 or 2.5.' }
  const hbar = Number(trimmed)
  if (hbar < MIN_HBAR || hbar > MAX_HBAR)
    return { ok: false, error: `Choose between ${MIN_HBAR} and ${MAX_HBAR} HBAR.` }
  return { ok: true, hbar }
}

const toTinybars = (hbar: number) => {
  const [whole = '0', fraction = ''] = String(hbar).split('.')
  return (BigInt(whole) * 100_000_000n + BigInt(fraction.padEnd(8, '0').slice(0, 8))).toString()
}

/**
 * The agent's account: a list of two keys of which one alone may sign, the agent's key and the
 * wallet's, so the owner can always withdraw the funds or take the agent's key off. One token
 * slot lets it receive USDC.
 */
export function accountIntent(
  pairing: Pick<Pairing, 'role' | 'agentPublicKey'>,
  walletKey: PublicKeyHex,
  hbar: number,
): AccountCreateIntent {
  return {
    kind: 'accountCreate',
    keys: [
      { type: 'ED25519', hex: pairing.agentPublicKey, label: 'Agent' },
      { ...walletKey, label: 'Your wallet' },
    ],
    threshold: 1,
    initialTinybars: toTinybars(hbar),
    maxAutoAssociations: 1,
    accountMemo: `probono:agent:${pairing.role}`,
    label: `Agent account for a ${ROLE_NAMES[pairing.role]}`,
  }
}

/** Starting the account later than this before the code expires risks a refused pairing. */
export const MIN_TIME_LEFT_MS = 3 * 60 * 1000

/** Which step the page is on, read from the pairing (and the account this browser created). */
export type ConnectStep =
  | { kind: 'expired' }
  | { kind: 'create'; tooLate: boolean }
  | { kind: 'attach' }
  | { kind: 'apply'; accountId: string }
  | { kind: 'done'; accountId: string; applicationId: string | null }

/** Only labs and providers apply for a name here: donors give first, buyers need none. */
export const appliesHere = (role: PairingRole) => role === 'lab' || role === 'provider'

/** `createdHere`: this browser already sent the transaction that creates the account. */
export function stepOf(pairing: Pairing, createdHere: boolean, now: number): ConnectStep {
  if (pairing.status === 'expired') {
    // An account this browser created before the code ran out can no longer be attached.
    return { kind: 'expired' }
  }
  if (pairing.status === 'waiting') {
    if (createdHere) return { kind: 'attach' }
    return { kind: 'create', tooLate: Date.parse(pairing.expiresAt) - now < MIN_TIME_LEFT_MS }
  }
  const accountId = pairing.accountId ?? ''
  if (pairing.status === 'account_created' && appliesHere(pairing.role))
    return { kind: 'apply', accountId }
  return { kind: 'done', accountId, applicationId: pairing.applicationId }
}
