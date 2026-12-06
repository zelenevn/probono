import { hashscanUrl, ToolsError, type ToolsReasonCode } from '@probono/tools'

export const serverReasonCodes = [
  'agent_paused',
  'session_spend_ceiling',
  'session_call_ceiling',
  'session_hbar_ceiling',
  'proposal_after_rejection',
  'input_invalid',
  'tool_not_in_role',
  'decision_log_failed',
  'not_connected',
] as const

export type ServerReasonCode = (typeof serverReasonCodes)[number]

export type ReasonCode = ToolsReasonCode | ServerReasonCode

export type Transaction = { what: string; id: string; hashscan: string }

export type Data = Record<string, unknown>

export type ToolResult =
  | { ok: true; tool: string; data: Data; transactions: Transaction[]; notice?: string }
  | {
      ok: false
      tool: string
      reason: ReasonCode
      detail: string
      next: string
      transactions: Transaction[]
      notice?: string
    }

export function transaction(what: string, id: string): Transaction {
  return { what, id, hashscan: hashscanUrl(id) }
}

const nextSteps: Record<ReasonCode, string> = {
  agent_paused:
    'The owner paused this agent. Do not retry; report that you stopped because the agent is paused.',
  session_spend_ceiling:
    'This session may not spend or give that much more. Use a smaller amount if one fits, otherwise stop and report what was done.',
  session_call_ceiling:
    'This session has used all of its money-moving calls. Stop and report what was done.',
  session_hbar_ceiling:
    'This session may not swap that much more HBAR. Do not swap again in this session; report what was done.',
  proposal_after_rejection:
    'A swap proposal was already rejected in this session. Do not propose another swap; report the rejection and its rule.',
  input_invalid: 'Fix the input named in the detail and call the tool again.',
  tool_not_in_role: 'This tool does not exist for this agent’s role. Use only the tools listed.',
  decision_log_failed:
    'The owner’s decision log cannot be written, so no money may move in this session. Stop and tell the owner.',
  not_connected:
    'This agent has no account yet. Call start_pairing, show the user the link, the code and the fingerprint, and wait while they connect their wallet in the browser; then call connection_status. Once it reads connected, call the tool again; no restart is needed.',
  request_invalid:
    'The input or the request it names is not valid; check the IDs and values in the detail.',
  endpoint_invalid: 'The provider names an endpoint that cannot be used; pick another provider.',
  provider_unreachable:
    'The provider did not answer. Nothing was paid; try once more later, or pick another provider.',
  provider_error:
    'The provider broke the payment contract. Nothing was paid; pick another provider.',
  quote_invalid:
    'The provider’s price or payee is not acceptable. Nothing was paid; do not retry with this provider.',
  network_not_allowed: 'The provider wants payment on another network. Nothing was paid.',
  asset_not_allowed: 'The provider wants payment in another asset. Nothing was paid.',
  over_max_amount:
    'The price is above the maximum you set. Nothing was paid; raise the maximum only if the plan allows it.',
  payment_invalid: 'The payment did not match the quote and was not sent. Report this.',
  payment_failed:
    'The payment failed on the ledger. Check the transaction link; do not repeat the call without reporting it.',
  payment_expired:
    'The payment never reached the ledger and has expired. It is safe to call again.',
  paid_but_no_answer:
    'The payment went through but no answer came. Do not repeat the call; report the transaction.',
  mirror_error:
    'The ledger could not be read, so the outcome is unknown. Do not repeat; report the transaction if one is given.',
  payer_invalid: 'The paying account is not configured correctly. Stop and tell the owner.',
  record_failed:
    'A local record could not be written. Stop and tell the owner; the transaction, if any, is in this result.',
  aborted: 'The call was cancelled after signing. Report the transaction; do not repeat.',
  unexpected_error:
    'Something unexpected failed. Stop and report the detail and any transaction in this result.',
  config_invalid: 'A setting is missing or malformed. Stop and tell the owner which one.',
  key_store_failed: 'The grant key store failed. Stop and tell the owner.',
  grant_unknown: 'This agent holds no key for that grant. Use a grant this agent opened.',
  grant_key_invalid:
    'The new grant account’s key is wrong, so the grant must not be used. Stop and report the grant ID.',
  platform_unreachable:
    'The platform API did not answer. Nothing was submitted, uploaded or posted; try once more later.',
  platform_error:
    'The platform API refused or failed for the reason in the detail. Nothing was posted; fix what it names, or stop and tell the owner.',
  lab_delisted:
    'The lab’s name is delisted, so the signer opens no grant for it. Do not retry; tell the owner.',
  lab_name_mismatch:
    'The configured lab name does not resolve in ENS to this agent’s account. Do not retry; tell the owner to check the name and the account.',
  lab_name_invalid:
    'The configured name is not a lab name under labs.probono.eth. Do not retry; tell the owner, or apply for a lab name with apply_for_name.',
  lab_key_not_on_account:
    'This agent’s key is not a key of the lab’s account that may sign alone. Do not retry; tell the owner.',
  names_not_from_ens:
    'This policy signer does not read names from ENS, so it opens grants only with its token. Do not retry; tell the owner.',
  ens_unavailable: 'The signer could not read ENS just now; nothing was created. Try again later.',
  too_many_open_grants:
    'The signer has as many grants open as it allows. Nothing was created; wait until grants close, then try again.',
  too_many_open_grants_for_lab:
    'This lab already has as many open grants as the signer allows. Nothing was created; wait until one of its grants closes, then try again.',
  too_many_grants_for_lab_today:
    'This lab has opened as many grants in the last 24 hours as the signer allows. Nothing was created; wait until an earlier grant is a day old, then try again.',
  already_connected:
    'This agent is already connected to an account. Do not start another pairing; read the connection with connection_status.',
  pairing_expired:
    'The pairing code expired before a wallet created the account. Start a new pairing and show the user the new link, code and fingerprint.',
  pairing_key_mismatch:
    'The account the wallet created does not let this agent’s key sign, so nothing was saved. Tell the user, and start a new pairing only if they ask.',
  name_rejected:
    'The application for the agent’s name was rejected. Report the reason to the user; they may apply again for another name on the platform.',
  indexer_error:
    'The indexer could not be read, so the market figures are unknown. Try once more later; nothing on the node changed.',
  model_server_error:
    'The model server on this node did not answer as expected. Check that Ollama is running at the configured address; nothing on the node changed.',
  decision_superseded:
    'A newer serving decision was proposed after this one. Apply only the newest: call propose_serving again if needed, then apply_serving with its ID.',
  decision_not_serve:
    'The decision is keep or idle, so there is nothing to apply. Report the decision and its reason; do not apply anything.',
  model_unavailable:
    'The model server could not pull the model; nothing else on the node changed. Report it to the owner; do not retry in this round.',
  decision_changed:
    'The model’s real speed overturned the decision, so nothing on the node changed. Report the measured speed; a new round starts from fresh readings.',
  apply_failed:
    'The gateway did not come back as decided. The detail says whether the previous prices were put back; report it to the owner, who should check the node before the next round.',
  signer_unreachable: 'The policy signer did not answer. Try once more later; nothing was spent.',
  signer_error:
    'The policy signer answered with an error. Check the grant ID; report it if it persists.',
  signer_refused:
    'The policy signer refused this payment for the reason in the detail. Do not retry the same call; adjust or stop.',
  node_copies_differ: 'The signer built an inconsistent payment; it was not signed. Report this.',
  transfer_mismatch:
    'The signer built a different payment than asked; it was not signed. Report this.',
  fee_payer_mismatch:
    'The signer built the payment for another fee payer; it was not signed. Report this.',
  valid_start_in_future: 'The payment’s clock is off; it was not signed. Try once more.',
  validity_too_short: 'The payment would expire too soon; it was not signed. Try once more.',
  policy_signature_missing:
    'The signer did not sign with the policy key; nothing was sent. Report this.',
  unexpected_signature:
    'The payment carried an unexpected signature; nothing was sent. Report this.',
  post_failed:
    'Posting to the topic failed. If a transaction is shown, money already moved; report it rather than repeating.',
  resolver_failed: 'The name directory is not available. Stop and tell the owner.',
  name_unresolved: 'That name does not resolve. Check the spelling or pick another provider.',
  provider_not_active: 'That provider is not active. Pick another provider.',
  verification_required:
    'The request failed the checks named in the detail. Do not fund it; report which checks failed.',
  grant_not_open:
    'The grant is no longer open for funding (past its deadline or already funded). Do not fund it.',
  over_gap: 'The grant needs less than that, or nothing. Fund at most the gap, or move on.',
  mandate_exceeded:
    'Your mandate does not allow this gift. Give less if the detail allows any, otherwise move on.',
  funding_failed:
    'The transfer failed on the ledger. Report the transaction; do not repeat at once.',
  funding_unconfirmed:
    'The transfer is not visible yet and counts as given. Do not give again; report the transaction.',
  funding_pending:
    'An earlier gift to this grant is still unconfirmed. Do not give again now; report it.',
  donations_locked:
    'Another run is giving right now. Do not retry in this run; report that the record was locked.',
  swap_quote_failed:
    'The exchange could not be quoted, so nothing can be decided now. Nothing moved; report it and try in a later run.',
  decision_unknown:
    'No decision with that ID is on the request feed. Use the decision ID that propose_swap returned.',
  decision_not_ours:
    'That decision was published by another account. Only this donor’s own decisions can be executed.',
  decision_rejected:
    'The policy rejected that decision, so it cannot be executed. Report the rule that failed.',
  decision_not_a_swap: 'That decision was to wait or skip; there is nothing to execute.',
  decision_stale:
    'The decision’s quote is too old to trade on. Propose again with a fresh quote if a swap is still needed.',
  decision_executed:
    'That decision has already been executed. Do not swap again; check the swap on the feed.',
  policy_changed:
    'The owner changed the treasury policy after this decision. Propose again under the current policy.',
  swap_pending:
    'An earlier swap has no definite answer yet and counts as swapped. Do not swap again now; report it.',
  swap_limit_exceeded:
    'A swap limit no longer has room for this decision. Do not swap; report which limit the detail names.',
  swap_failed:
    'The ledger refused the swap, so no HBAR left the account but the fee. Report it; do not repeat at once.',
  swap_unconfirmed:
    'The swap is not visible yet and counts as swapped. Do not swap again; report the transaction.',
  swaps_locked:
    'Another run is swapping right now. Do not retry in this run; report that the record was locked.',
  swap_unpublished:
    'An earlier swap happened but its treasury.swap message could not be published, so no new swap is allowed. Report the transaction; do not swap again in this run.',
}

export function nextStep(reason: ReasonCode): string {
  return nextSteps[reason]
}

export function succeeded(tool: string, data: Data, transactions: Transaction[] = []): ToolResult {
  return { ok: true, tool, data, transactions }
}

export function refused(
  tool: string,
  reason: ReasonCode,
  detail: string,
  transactions: Transaction[] = [],
): ToolResult {
  return { ok: false, tool, reason, detail, next: nextStep(reason), transactions }
}

export function fromError(tool: string, error: unknown): ToolResult {
  if (error instanceof ToolsError) {
    const transactions = error.transactionId
      ? [transaction('payment or transfer this failure concerns', error.transactionId)]
      : []
    return refused(tool, error.reason, error.detail, transactions)
  }
  const detail = error instanceof Error ? error.message : String(error)
  return refused(tool, 'unexpected_error', detail)
}
