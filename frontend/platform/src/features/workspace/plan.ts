import { canonicalBytes } from '../../shared/canonical'
import { MAX_TOPIC_MESSAGE_BYTES } from '../../shared/wallet/intents'
import { type GrantRequest, type GrantResult, grantRequest, grantResult } from '../grants/messages'

// Pure rules of the lab workspace: plan and budget math, form checks, and the two messages the
// wallet publishes (grant.request, grant.result) as canonical JSON bytes. No React, no fetch.

export const MAX_PLAN_LINES = 4
export const MAX_TITLE = 80
export const MAX_PROMPT = 16_000
/** Specifications and reports the platform API hosts: at most 1 MB. */
export const MAX_UPLOAD_BYTES = 1_000_000
export const USDC_DECIMALS = 6

export type PlanLineDraft = {
  provider: string
  model: string
  calls: number
  /** Price of one call in USDC base units, from POST /quotes; null until quoted. */
  unitPrice: string | null
}

export type GrantDraft = {
  title: string
  spec: string
  plan: PlanLineDraft[]
  /** Epoch seconds. */
  fundBy: number
  spendBy: number
}

export const lineCost = (line: Pick<PlanLineDraft, 'calls' | 'unitPrice'>): bigint | null =>
  line.unitPrice === null ? null : BigInt(line.calls) * BigInt(line.unitPrice)

/** Σ calls × unitPrice in USDC base units; null while any line has no quote. */
export function budgetOf(plan: ReadonlyArray<Pick<PlanLineDraft, 'calls' | 'unitPrice'>>) {
  let sum = 0n
  for (const line of plan) {
    const cost = lineCost(line)
    if (cost === null) return null
    sum += cost
  }
  return sum
}

/** "0.0025" from 2500 base units: exact, no floating point, no trailing zeros past two. */
export function formatUsdc(base: string | bigint): string {
  const value = BigInt(base)
  const negative = value < 0n
  const abs = negative ? -value : value
  const scale = 10n ** BigInt(USDC_DECIMALS)
  const whole = (abs / scale).toString().replace(/\B(?=(\d{3})+(?!\d))/g, ',')
  const fraction = (abs % scale).toString().padStart(USDC_DECIMALS, '0').replace(/0+$/, '')
  return `${negative ? '-' : ''}${whole}.${fraction.padEnd(2, '0')}`
}

/** Models a provider lists in ENS: a comma list; a URL (a manifest) gives no fixed list. */
export function listedModels(models: string | null | undefined): string[] {
  if (!models || /^https?:\/\//i.test(models.trim())) return []
  return models
    .split(',')
    .map((m) => m.trim())
    .filter(Boolean)
}

/** `datetime-local` value ("2026-12-10T18:00") in the person's time zone → epoch seconds. */
export function toEpochSeconds(local: string): number | null {
  if (!local) return null
  const ms = new Date(local).getTime()
  return Number.isFinite(ms) ? Math.floor(ms / 1000) : null
}

export const utf8Bytes = (text: string) => new TextEncoder().encode(text)

export type DraftErrors = Partial<Record<'title' | 'spec' | 'plan' | 'fundBy' | 'spendBy', string>>

/** Checks a person can fix in the form. Empty object: ready to open. */
export function checkDraft(
  draft: {
    title: string
    spec: string
    plan: PlanLineDraft[]
    fundBy: number | null
    spendBy: number | null
  },
  nowSeconds: number,
): DraftErrors {
  const errors: DraftErrors = {}
  const title = draft.title.trim()
  if (!title) errors.title = 'Give the grant a title.'
  else if (title.length > MAX_TITLE) errors.title = `At most ${MAX_TITLE} characters.`

  if (!draft.spec.trim()) errors.spec = 'Write the specification donors will read.'
  else if (utf8Bytes(draft.spec).length > MAX_UPLOAD_BYTES)
    errors.spec = 'The specification is larger than 1 MB.'

  if (draft.plan.length === 0) errors.plan = 'Add at least one plan line.'
  else if (draft.plan.length > MAX_PLAN_LINES) errors.plan = `At most ${MAX_PLAN_LINES} lines.`
  else if (draft.plan.some((l) => !l.provider || !l.model))
    errors.plan = 'Choose a provider and a model on every line.'
  else if (draft.plan.some((l) => !Number.isSafeInteger(l.calls) || l.calls < 1))
    errors.plan = 'Every line needs at least one call.'
  else if (draft.plan.some((l) => l.unitPrice === null))
    errors.plan = 'Wait for the price of every line.'
  else if (budgetOf(draft.plan) === 0n) errors.plan = 'The budget is zero.'

  if (draft.fundBy === null) errors.fundBy = 'Choose when funding closes.'
  else if (draft.fundBy <= nowSeconds) errors.fundBy = 'Choose a time in the future.'
  if (draft.spendBy === null) errors.spendBy = 'Choose when spending ends.'
  else if (draft.fundBy !== null && draft.spendBy < draft.fundBy)
    errors.spendBy = 'Spending cannot end before funding closes.'
  return errors
}

export type Built<M> = { ok: true; message: M; bytes: Uint8Array } | { ok: false; error: string }

function encode<M>(message: M): Built<M> {
  const bytes = canonicalBytes(message)
  if (bytes.length > MAX_TOPIC_MESSAGE_BYTES) {
    return {
      ok: false,
      error: `The message is ${bytes.length} bytes; Hedera takes at most ${MAX_TOPIC_MESSAGE_BYTES}. Shorten the title or the plan.`,
    }
  }
  return { ok: true, message, bytes }
}

const firstIssue = (issues: ReadonlyArray<{ path: PropertyKey[]; message: string }>) => {
  const issue = issues[0]
  if (!issue) return 'The message is not valid.'
  return issue.path.length ? `${issue.path.join('.')}: ${issue.message}` : issue.message
}

/** grant.request exactly as the agents publish it (agents/tools post-request.ts). */
export function buildGrantRequest(input: {
  grantId: string
  lab: string
  title: string
  specUri: string
  specHash: string
  plan: ReadonlyArray<PlanLineDraft>
  fundBy: number
  spendBy: number
  account: string
}): Built<GrantRequest> {
  const plan = input.plan.map((l) => ({
    provider: l.provider,
    model: l.model,
    calls: l.calls,
    unitPrice: l.unitPrice ?? '',
  }))
  const budget = budgetOf(input.plan)
  const parsed = grantRequest.safeParse({
    v: 1,
    type: 'grant.request',
    grantId: input.grantId,
    lab: input.lab,
    title: input.title.trim(),
    specUri: input.specUri,
    specHash: input.specHash,
    plan,
    budget: budget === null ? '' : budget.toString(),
    fundBy: input.fundBy,
    spendBy: input.spendBy,
    account: input.account,
  })
  if (!parsed.success) return { ok: false, error: firstIssue(parsed.error.issues) }
  return encode(parsed.data)
}

/** grant.result: the report's address and SHA-256. */
export function buildGrantResult(input: {
  grantId: string
  resultUri: string
  resultHash: string
}): Built<GrantResult> {
  const parsed = grantResult.safeParse({ v: 1, type: 'grant.result', ...input })
  if (!parsed.success) return { ok: false, error: firstIssue(parsed.error.issues) }
  return encode(parsed.data)
}

/** Base64 of bytes, in chunks so a 1 MB file does not overflow the call stack. */
export function toBase64(bytes: Uint8Array): string {
  let binary = ''
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000))
  }
  return btoa(binary)
}

/** Remaining budget: budget − spent, never below zero. */
export function remaining(budget: string | null | undefined, spent: string): bigint | null {
  if (budget === null || budget === undefined) return null
  const left = BigInt(budget) - BigInt(spent)
  return left > 0n ? left : 0n
}

/** Refusal and error codes from the web runner, the signer and the platform API, in plain words. */
const REASONS: Record<string, string> = {
  not_in_plan: 'This provider and model are outside the grant plan.',
  over_budget: 'This call would go over the plan budget for this line or the grant.',
  provider_delisted: 'The provider has been delisted, so the signer will not pay it.',
  provider_not_found: 'The provider name does not resolve in ENS.',
  provider_status_unknown: "The provider's status could not be read, so the signer refused.",
  provider_unreachable: 'The provider did not answer. No money moved.',
  provider_error: 'The provider answered with an error. No money moved.',
  grant_not_active: 'The grant is not active: it is not fully funded yet, or it has ended.',
  grant_past_spend_by: 'The spending deadline has passed.',
  grant_result_posted: 'The result is already published, so no more calls can be paid.',
  grant_unexpected_debit: 'Money left the grant account unexpectedly; the signer stopped paying.',
  amount_above_unit_price: 'The provider asked more than the planned price per call.',
  amount_above_call_cap: 'The provider asked more than one call may cost.',
  payee_mismatch: "The provider asked to be paid on an account its ENS name doesn't list.",
  prompt_too_long: `The prompt is longer than ${MAX_PROMPT.toLocaleString('en-US')} characters.`,
  too_many_open_grants: 'You already have three open grants. Close one before opening another.',
  name_not_yours: "The lab name doesn't point to the account you signed in with.",
  unauthorized: 'Your session has ended. Sign in again.',
  session_expired: 'Your session has ended. Sign in again.',
  signature_invalid: "The signature doesn't match your wallet account.",
  message_expired: 'The signature is older than 10 minutes. Sign again.',
  message_invalid: 'The signed text was not accepted. Sign again.',
  nonce_reused: 'This signature was already used. Sign again.',
  not_lab_account: "Only the lab's own account can upload files for this grant.",
  too_large: 'The file is larger than 1 MB.',
  already_published: 'The file can no longer be replaced: the message pointing to it is published.',
  unknown_grant: 'The service does not know this grant.',
  unreachable: 'The service could not be reached. Try again.',
  mirror_unavailable: "The service couldn't read the Hedera Mirror Node. Try again.",
}

export function reasonText(code: string, status: number | null = null): string {
  const known = REASONS[code]
  if (known) return known
  if (status === 502)
    return "The service couldn't read its sources. This isn't your fault; try again."
  if (status !== null && status >= 500) return 'The service failed on its side. Try again.'
  return 'The service refused this.'
}
