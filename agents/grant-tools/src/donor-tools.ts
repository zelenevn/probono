import { checkNames, formatUsdc } from '@probono/tools'
import { z } from 'zod'
import { grantStatusTool } from './lab-tools.ts'
import { transaction } from './results.ts'
import { type ToolSpec, usdcInput } from './tools.ts'

const grantId = z.string().min(4).max(40).describe('The grant ID, like grant-0123456789abcdef')

const REFUSALS_ARE_RESULTS =
  'A refusal is a normal result with ok false, a reason code and a next step; read them before acting.'

const listRequests: ToolSpec = {
  name: 'list_requests',
  title: 'List open funding requests',
  description: `List the research grants that labs have published for funding, newest included, each with its title, lab, budget, deadlines, state and funding gap (how much it still needs). Only requests whose state is open and whose gap is above zero can be funded. Free and read-only. Pass after_sequence to see only requests after one you have already seen. ${REFUSALS_ARE_RESULTS}`,
  kind: 'read',
  input: z.object({ after_sequence: z.number().int().min(0).optional() }),
  run: async (input, { backend }) => {
    const after = typeof input.after_sequence === 'number' ? input.after_sequence : 0
    const listing = await backend.listRequests(after)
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
          fundBy: new Date(item.request.fundBy * 1000).toISOString(),
          spendBy: new Date(item.request.spendBy * 1000).toISOString(),
          note: item.note,
        })),
        nextSequence: listing.nextSequence,
      },
    }
  },
}

const verifyRequest: ToolSpec = {
  name: 'verify_request',
  title: 'Check a funding request before giving',
  description: `Run the five checks on one published request: labName (the lab’s name resolves to the account that published it), accountKey (the grant account can only spend through the policy signer), providers (every provider in the plan is active), budget (the budget equals the plan priced at live quotes) and mandate (your mandate still allows a gift to it). Returns each check with its reason, passed (all five) and allowedUsdc, what the mandate allows for this grant. Free and read-only. fund_grant runs the same checks again itself, so a result from here cannot be passed on. ${REFUSALS_ARE_RESULTS}`,
  kind: 'read',
  input: z.object({ grant_id: grantId }),
  run: async (input, { backend }) => {
    const { listed, verification } = await backend.verifyRequest(String(input.grant_id))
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
}

const fundGrant: ToolSpec = {
  name: 'fund_grant',
  title: 'Give USDC to a grant',
  description: `Give USDC from the donor’s account to one open grant. Before any money moves this tool verifies the request again (all five checks must pass), reads the funding gap and applies your mandate, so it never gives more than the grant needs or the mandate allows. Without amount_usdc it gives the most that fits; with it, exactly that amount or a refusal. This moves real money: the amount given, plus a small HBAR fee. Returns the amount and the transfer and funding-message transactions. Refusals such as verification_required, grant_not_open, over_gap or mandate_exceeded mean nothing was given. ${REFUSALS_ARE_RESULTS}`,
  kind: 'spend',
  input: z.object({
    grant_id: grantId,
    amount_usdc: z
      .string()
      .optional()
      .describe('An exact amount to give, like "0.02"; omit to give the most that fits'),
  }),
  spendCap: (input) =>
    typeof input.amount_usdc === 'string' ? usdcInput(input.amount_usdc, 'amount_usdc') : undefined,
  run: async (input, { backend, limit }) => {
    const id = String(input.grant_id)
    const funded = await backend.fundGrant(
      typeof input.amount_usdc === 'string'
        ? { grantId: id, amount: usdcInput(input.amount_usdc, 'amount_usdc') }
        : { grantId: id, limit },
    )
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
      spent: funded.amount,
    }
  },
}

const donorStanding: ToolSpec = {
  name: 'donor_standing',
  title: 'What this donor has given and may still give',
  description: `Show this donor’s mandate (the most per grant, the largest share of one grant’s budget, the total budget), what it has given so far (confirmed and still pending), how much of the total budget is left, and what this session may still give under the owner’s session ceiling. Free and read-only. Use it at the start to plan, and at the end for the report. ${REFUSALS_ARE_RESULTS}`,
  kind: 'read',
  input: z.object({}),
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
}

export const donorTools: readonly ToolSpec[] = [
  listRequests,
  verifyRequest,
  fundGrant,
  grantStatusTool,
  donorStanding,
]
