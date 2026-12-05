import {
  checkNames,
  formatHbar,
  formatUsdc,
  isSwap,
  swapActions,
  type TreasuryQuote,
} from '@probono/tools'
import { z } from 'zod'
import { applicationTools } from './application-tools.ts'
import { afterSequence, grantId, isoOfSeconds, noInput, REFUSALS_ARE_RESULTS } from './fields.ts'
import { grantStatusTool } from './lab-tools.ts'
import { transaction } from './results.ts'
import { defineTool, hbarInput, RefusedError, type ToolSpec, usdcInput } from './tools.ts'

const listRequests = defineTool({
  name: 'list_requests',
  title: 'List open funding requests',
  description: `List the research grants that labs have published for funding, newest included, each with its title, lab, budget, deadlines, state and funding gap (how much it still needs). Only requests whose state is open and whose gap is above zero can be funded. Free and read-only. Pass after_sequence to see only requests after one you have already seen. ${REFUSALS_ARE_RESULTS}`,
  kind: 'read',
  input: z.object({ after_sequence: afterSequence }),
  run: async (input, { backend }) => {
    const listing = await backend.listRequests(input.after_sequence)
    return {
      data: {
        requests: listing.requests.map((item) => ({
          sequenceNumber: item.sequenceNumber,
          grantId: item.request.grantId,
          title: item.request.title,
          lab: item.request.lab,
          account: item.request.account,
          budgetUsdc: formatUsdc(BigInt(item.request.budget)),
          gapUsdc: formatUsdc(item.gap),
          state: item.view?.state ?? 'unknown',
          fundBy: isoOfSeconds(item.request.fundBy),
          spendBy: isoOfSeconds(item.request.spendBy),
          note: item.note,
        })),
        nextSequence: listing.nextSequence,
      },
    }
  },
})

const verifyRequest = defineTool({
  name: 'verify_request',
  title: 'Check a funding request before giving',
  description: `Run the five checks on one published request: labName (the lab’s name resolves to the account that published it), accountKey (the grant account can only spend through the policy signer), providers (every provider in the plan is active), budget (the budget equals the plan priced at live quotes) and mandate (your mandate still allows a gift to it). Returns each check with its reason, passed (all five) and allowedUsdc, what the mandate allows for this grant. Free and read-only. fund_grant runs the same checks again itself, so a result from here cannot be passed on. ${REFUSALS_ARE_RESULTS}`,
  kind: 'read',
  input: z.object({ grant_id: grantId }),
  run: async (input, { backend }) => {
    const { listed, verification } = await backend.verifyRequest(input.grant_id)
    return {
      data: {
        grantId: verification.grantId,
        title: listed.request.title,
        lab: listed.request.lab,
        state: listed.view?.state ?? 'unknown',
        gapUsdc: formatUsdc(listed.gap),
        passed: verification.passed,
        failed: checkNames.filter((name) => !verification.checks[name].ok),
        checks: verification.checks,
        allowedUsdc: formatUsdc(verification.allowed),
      },
    }
  },
})

const fundGrant = defineTool({
  name: 'fund_grant',
  title: 'Give USDC to a grant',
  description: `Give USDC from the donor’s account to one open grant. Before any money moves this tool verifies the request again (all five checks must pass), reads the funding gap and applies your mandate, so it never gives more than the grant needs or the mandate allows. Without amount_usdc it gives the most that fits; with it, exactly that amount or a refusal. This moves real money: the amount given, plus a small HBAR fee. Returns the amount and the transfer and funding-message transactions. Refusals such as verification_required, grant_not_open, over_gap or mandate_exceeded mean nothing was given. ${REFUSALS_ARE_RESULTS}`,
  kind: 'spend',
  asset: 'usdc',
  input: z.object({
    grant_id: grantId,
    amount_usdc: z
      .string()
      .optional()
      .describe('An exact amount to give, like "0.02"; omit to give the most that fits'),
  }),
  spendCap: (input) =>
    input.amount_usdc === undefined ? undefined : usdcInput(input.amount_usdc, 'amount_usdc'),
  run: async (input, { backend, limit, reserve, moved }) => {
    const grantId = input.grant_id
    const funded = await backend.fundGrant(
      input.amount_usdc === undefined
        ? { grantId, limit, reserve }
        : { grantId, amount: limit, reserve },
    )
    moved(funded.amount)
    return {
      data: {
        grantId: funded.grantId,
        account: funded.verification.request.account,
        givenUsdc: formatUsdc(funded.amount),
        checks: funded.verification.checks,
      },
      transactions: [
        transaction('USDC transfer to the grant', funded.transactionId),
        transaction('grant.funding message', funded.funding.txId),
      ],
    }
  },
})

const donorStanding = defineTool({
  name: 'donor_standing',
  title: 'What this donor has given and may still give',
  description: `Show this donor’s mandate (the most per grant, the largest share of one grant’s budget, the total budget), what it has given so far (confirmed and still pending), how much of the total budget is left, and what this session may still give under the owner’s session ceiling. Free and read-only. Use it at the start to plan, and at the end for the report. ${REFUSALS_ARE_RESULTS}`,
  kind: 'read',
  input: noInput,
  run: async (_input, { backend, session }) => {
    const standing = await backend.donorStanding()
    return {
      data: {
        mandate: {
          maxPerGrantUsdc: formatUsdc(standing.mandate.maxPerGrant),
          maxSharePercent: standing.mandate.maxSharePercent,
          totalBudgetUsdc: formatUsdc(standing.mandate.totalBudget),
        },
        givenUsdc: formatUsdc(standing.given),
        confirmedUsdc: formatUsdc(standing.confirmed),
        pendingUsdc: formatUsdc(standing.pending),
        totalRoomUsdc: formatUsdc(standing.totalRoom),
        grants: standing.grants.map((grant) => ({
          grantId: grant.grantId,
          account: grant.account,
          confirmedUsdc: formatUsdc(grant.confirmed),
          pendingUsdc: formatUsdc(grant.pending),
        })),
        session: session.snapshot(),
      },
    }
  },
})

function quoteData(quote: TreasuryQuote) {
  const { inputs } = quote
  return {
    hbarBalance: formatHbar(inputs.hbarBalance),
    usdcBalance: formatUsdc(inputs.usdcBalance),
    requests: inputs.requests.map((request) => ({
      grantId: request.grantId,
      verified: request.passed,
      gapUsdc: formatUsdc(request.gap),
      mandateAllowsUsdc: formatUsdc(request.allowed),
      fundBy: isoOfSeconds(request.fundBy),
    })),
    usdcNeeded: formatUsdc(quote.usdcNeeded),
    hbarForNeed: quote.hbarForNeed === null ? null : formatHbar(quote.hbarForNeed),
    quote: {
      hbarIn: formatHbar(inputs.quote.hbarIn),
      usdcOut: formatUsdc(inputs.quote.usdcOut),
      at: isoOfSeconds(inputs.quote.at),
    },
    reference: {
      usdcOut: formatUsdc(quote.referenceUsdcOut),
      rate: `${inputs.reference.centEquivalent} US cents per ${inputs.reference.hbarEquivalent} HBAR`,
    },
    swappedLast24hHbar: formatHbar(inputs.swapped24h),
    pendingSwaps: quote.pendingSwaps.map((swap) => ({
      decisionId: swap.decisionId,
      transactionId: swap.transactionId,
      hbarIn: formatHbar(swap.hbarIn),
    })),
  }
}

const decisionId = z
  .string()
  .regex(/^[a-z0-9-]{4,40}$/)
  .describe('The decision ID that propose_swap returned, like swap-0123456789abcdef')

const quoteSwap = defineTool({
  name: 'quote_swap',
  title: 'Read what a swap of HBAR for USDC would need and get',
  description: `Gather everything a swap decision rests on: the donor’s HBAR and USDC balances, the open requests with whether each passed all five checks, its funding gap and what the mandate allows, the USDC still needed for the verified ones beyond what the donor holds, the HBAR that need would take (hbarForNeed), a live SaucerSwap quote, what Hedera’s own exchange rate would give for the same HBAR, and the HBAR already swapped in the last 24 hours. Without amount_hbar the quote is for hbarForNeed. Free and read-only. ${REFUSALS_ARE_RESULTS}`,
  kind: 'read',
  input: z.object({
    amount_hbar: z
      .string()
      .optional()
      .describe('An amount of HBAR to quote, like "2.5"; omit to quote what the need takes'),
  }),
  run: async (input, { backend }) => {
    const amount =
      input.amount_hbar === undefined ? null : hbarInput(input.amount_hbar, 'amount_hbar')
    return { data: quoteData(await backend.treasuryQuote(amount)) }
  },
})

const proposeSwap = defineTool({
  name: 'propose_swap',
  title: 'Propose a swap decision, which the donor’s policy approves or rejects',
  description: `Propose what to do about USDC for verified grants: full (swap what the need takes), partial (swap less), wait or skip, with the amount of HBAR and one sentence saying why. The tool takes a fresh quote for exactly that amount and runs the donor’s fixed policy on it, then publishes the proposal and the verdict to the public request feed as treasury.decision, whatever the verdict. An approval carries the minimum USDC the swap must return; only execute_swap with the returned decision_id can then swap. A rejection names the one rule that failed (proposal, verified_grants, quote_age, max_swap, max_daily, hbar_reserve or max_deviation) and nothing is swapped. Use amount_hbar "0" to wait or skip. Posts one message (a small HBAR fee); moves no HBAR. ${REFUSALS_ARE_RESULTS}`,
  kind: 'post',
  input: z.object({
    action: z.enum(swapActions).describe('full, partial, wait or skip'),
    amount_hbar: z.string().describe('HBAR to swap, like "2.5"; "0" to wait or skip'),
    reason: z.string().min(1).max(200).describe('One sentence saying why'),
  }),
  run: async (input, { backend, session }) => {
    const swaps = isSwap(input.action)
    const earlier = session.rejectedProposal()
    if (swaps && earlier) {
      throw new RefusedError(
        'proposal_after_rejection',
        `the policy rejected ${earlier} in this session; a further swap proposal could only search for an amount the limits let through`,
      )
    }
    const amount = hbarInput(input.amount_hbar, 'amount_hbar', true)
    const proposed = await backend.proposeSwap({
      action: input.action,
      amount,
      reason: input.reason,
    })
    if (swaps && proposed.verdict.verdict === 'rejected')
      session.noteRejectedProposal(proposed.decisionId)
    const verdict = proposed.verdict
    return {
      data: {
        decisionId: proposed.decisionId,
        verdict: verdict.verdict,
        failedRule: verdict.verdict === 'rejected' ? verdict.failedRule : null,
        detail: verdict.verdict === 'rejected' ? verdict.detail : null,
        minimumUsdc: verdict.verdict === 'approved' && swaps ? formatUsdc(verdict.minOut) : null,
        quote: {
          hbarIn: formatHbar(proposed.inputs.quote.hbarIn),
          usdcOut: formatUsdc(proposed.inputs.quote.usdcOut),
        },
      },
      transactions: [transaction('treasury.decision message', proposed.decision.txId)],
    }
  },
})

const executeSwap = defineTool({
  name: 'execute_swap',
  title: 'Swap HBAR for USDC as an approved decision says',
  description: `Execute one approved swap decision by its ID. The amount and the minimum USDC come from the published decision and cannot be changed here; the swap has a two-minute deadline, and the ledger refuses it if it would return less than the minimum. Refused when the decision is unknown, another account’s, rejected, a wait or skip, already executed, too old to trade on, or when an earlier swap is still unconfirmed. This moves real HBAR: the approved amount, plus a small fee. Returns the HBAR spent, the USDC received as the ledger shows it, and the swap and treasury.swap transactions. ${REFUSALS_ARE_RESULTS}`,
  kind: 'spend',
  asset: 'hbar',
  input: z.object({ decision_id: decisionId }),
  run: async (input, { backend, reserve, moved }) => {
    const executed = await backend.executeSwap(input.decision_id, reserve)
    moved(executed.hbarIn)
    return {
      data: {
        decisionId: executed.decisionId,
        hbarSpent: formatHbar(executed.hbarIn),
        usdcReceived: formatUsdc(executed.usdcOut),
        minimumUsdc: formatUsdc(executed.minOut),
      },
      transactions: [
        transaction('HBAR to USDC swap on SaucerSwap', executed.transactionId),
        transaction('treasury.swap message', executed.swap.txId),
      ],
    }
  },
})

export const donorTools: readonly ToolSpec[] = [
  listRequests,
  verifyRequest,
  quoteSwap,
  proposeSwap,
  executeSwap,
  fundGrant,
  grantStatusTool,
  donorStanding,
  ...applicationTools,
]
