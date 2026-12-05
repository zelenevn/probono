// Every text the platform asks a wallet to sign with hedera_signMessage (HIP-820). Hedera has no
// sign-in standard, so the format follows EIP-4361 (Sign-In with Ethereum): plain ASCII lines a
// person can read in the wallet.
//
//   <domain> wants you to <purpose> with your Hedera account:
//   <accountId>
//
//   <title>
//
//   Key: value            (the action's own lines, in order)
//   Version: 1
//   Nonce: <32 hex>
//   Issued At: <ISO>
//   Expiration Time: <ISO, 10 minutes later>
//
// The wallet prefixes "\x19Hedera Signed Message:\n<length>" before signing; verifiers apply
// the same prefix (the rule in @hashgraph/hedera-wallet-connect).

export const SIGNED_MESSAGE_VERSION = '1'
/** How long a signed message stays valid. */
export const SIGNED_MESSAGE_TTL_MS = 10 * 60 * 1000

export type SignedMessageSpec = {
  /** Host the user is on, e.g. probono-platform.dadlidursl.workers.dev. */
  domain: string
  /** Completes "<domain> wants you to … with your Hedera account:", e.g. `sign in to Probono`. */
  purpose: string
  /** The signing account. */
  accountId: string
  /** Third block, e.g. `Probono sign-in`. */
  title: string
  /** The action's own `Key: value` lines, in order. */
  lines: ReadonlyArray<readonly [key: string, value: string]>
  nonce?: string
  now?: Date
}

/** 16 random bytes as hex. */
export function newNonce(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16))
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')
}

const LINE = /^[\x20-\x7e]+$/

function line(name: string, value: string): string {
  if (!LINE.test(value))
    throw new Error(`Signed message: ${name} must be a single line of ASCII text.`)
  return value
}

/** Builds the text. Throws when any value is empty, non-ASCII or spans lines. */
export function buildSignedMessage(spec: SignedMessageSpec): string {
  const issuedAt = spec.now ?? new Date()
  const expiresAt = new Date(issuedAt.getTime() + SIGNED_MESSAGE_TTL_MS)
  return [
    `${line('domain', spec.domain)} wants you to ${line('purpose', spec.purpose)} with your Hedera account:`,
    line('accountId', spec.accountId),
    '',
    line('title', spec.title),
    '',
    ...spec.lines.map(([key, value]) => `${line('key', key)}: ${line(key, value)}`),
    `Version: ${SIGNED_MESSAGE_VERSION}`,
    `Nonce: ${line('nonce', spec.nonce ?? newNonce())}`,
    `Issued At: ${issuedAt.toISOString()}`,
    `Expiration Time: ${expiresAt.toISOString()}`,
  ].join('\n')
}

/** Reads the title and `Key: value` lines back, for checks and tests. Null when it is not one. */
export function parseSignedMessage(
  text: string,
): { title: string; account: string; fields: Record<string, string> } | null {
  const lines = text.split('\n')
  if (lines.length < 6 || !lines[0]?.endsWith('with your Hedera account:')) return null
  const fields: Record<string, string> = {}
  for (const entry of lines.slice(5)) {
    const at = entry.indexOf(': ')
    if (at > 0) fields[entry.slice(0, at)] = entry.slice(at + 2)
  }
  return { title: lines[3] ?? '', account: lines[1] ?? '', fields }
}

/** The body most signed endpoints take: `{ accountId, message, signatureMap }`. */
export type SignedBody = { accountId: string; message: string; signatureMap: string }

/** The domain line for this page. */
export const pageDomain = (): string => window.location.host

// The exact templates the services parse line by line. Byte-for-byte tests in message.test.ts.

type Common = { domain: string; accountId: string; nonce?: string; now?: Date }

/** Web runner sign-in (POST /session). */
export const signInMessage = (c: Common): string =>
  buildSignedMessage({
    ...c,
    purpose: 'sign in to Probono',
    title: 'Probono sign-in',
    lines: [['Network', 'hedera:testnet']],
  })

/** Specification or report upload (POST /specs/{grantId}, POST /reports/{grantId}). */
export const uploadMessage = (
  c: Common & { kind: 'spec' | 'report'; grantId: string; sha256: string },
): string => {
  if (!/^[0-9a-f]{64}$/.test(c.sha256))
    throw new Error('Upload message: SHA-256 must be 64 lowercase hex characters.')
  return buildSignedMessage({
    domain: c.domain,
    accountId: c.accountId,
    nonce: c.nonce,
    now: c.now,
    purpose: 'sign a Probono upload',
    title: 'Probono upload',
    lines: [
      ['Kind', c.kind],
      ['Grant', c.grantId],
      ['SHA-256', c.sha256],
      ['Network', 'hedera:testnet'],
    ],
  })
}
