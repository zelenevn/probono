import { createHash } from 'node:crypto'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { formatUsdc, type GrantView } from '@probono/tools'
import { z } from 'zod'
import { transaction } from './results.ts'
import { promptRequest, type ToolSpec, usdcInput } from './tools.ts'

const grantId = z.string().min(4).max(40).describe('The grant ID, like grant-0123456789abcdef')
const providerName = z
  .string()
  .min(1)
  .describe('The provider’s name, like node-1.probono.eth, as listed in the name directory')
const model = z.string().min(1).max(64).describe('The model ID the provider sells')

const REFUSALS_ARE_RESULTS =
  'A refusal is a normal result with ok false, a reason code and a next step; read them before acting.'

export function viewData(view: GrantView) {
  const budget = view.terms?.budget ?? 0n
  const gap = view.state === 'open' && budget > view.accepted ? budget - view.accepted : 0n
  return {
    grantId: view.grantId,
    account: view.account,
    state: view.state,
    budgetUsdc: formatUsdc(budget),
    fundedUsdc: formatUsdc(view.accepted),
    spentUsdc: formatUsdc(view.spent),
    gapUsdc: formatUsdc(gap),
    fundBy: view.terms ? new Date(view.terms.fundBy * 1000).toISOString() : null,
    spendBy: view.terms ? new Date(view.terms.spendBy * 1000).toISOString() : null,
  }
}

async function storedText(dataDir: string, text: string) {
  const hash = createHash('sha256').update(text).digest('hex')
  const directory = join(dataDir, 'texts')
  await mkdir(directory, { recursive: true, mode: 0o700 })
  await writeFile(join(directory, `${hash}.md`), text, { mode: 0o600 })
  return { hash, uri: `urn:sha256:${hash}` }
}

export const grantStatusTool: ToolSpec = {
  name: 'grant_status',
  title: 'Read a grant’s state',
  description: `Read one research grant’s current state from the policy signer, which works it out from the public ledger: awaiting_request, open (collecting donations), active (funded, the lab may spend), expired (not funded in time) or closed. Also returns the budget, how much is funded and spent, the funding gap and both deadlines. Free and read-only; use it whenever you need to know where a grant stands. ${REFUSALS_ARE_RESULTS}`,
  kind: 'read',
  input: z.object({ grant_id: grantId }),
  run: async (input, { backend }) => ({
    data: viewData(await backend.grantStatus(String(input.grant_id))),
  }),
}

const quoteProvider: ToolSpec = {
  name: 'quote_provider',
  title: 'Price one call from a provider',
  description: `Ask a provider of AI model calls what one call to one model costs, in USDC. A provider charges one price per model. Use it to price the work before opening a grant: the grant’s budget is calls × this price for each line of the plan. Free: nothing is paid and nothing is posted. Refusals such as name_unresolved or provider_not_active mean this provider cannot be used. ${REFUSALS_ARE_RESULTS}`,
  kind: 'read',
  input: z.object({ provider: providerName, model }),
  run: async (input, { backend }) => {
    const price = await backend.priceOf(String(input.provider), String(input.model))
    return {
      data: {
        provider: input.provider,
        model: input.model,
        unitPriceUsdc: formatUsdc(price.unitPrice),
        payTo: price.account,
      },
    }
  },
}

const openGrant: ToolSpec = {
  name: 'open_grant',
  title: 'Open a new grant account',
  description: `Open a new research grant: the policy signer creates a Hedera account whose key is shared between the policy signer and a new key kept on this machine, so money in it can only be spent within the plan you publish next. Use it once per piece of work, before publish_request. It moves no USDC; the signer pays the account fee. Returns the grant ID and account. ${REFUSALS_ARE_RESULTS}`,
  kind: 'post',
  input: z.object({}),
  run: async (_input, { backend }) => {
    const opened = await backend.openGrant()
    return {
      data: { grantId: opened.grantId, account: opened.accountId },
      transactions: [transaction('grant account creation', opened.transactionId)],
    }
  },
}

const planLine = z.object({
  provider: providerName,
  model,
  calls: z.number().int().min(1).max(1000).describe('How many calls of this model the work needs'),
})

const publishRequest: ToolSpec = {
  name: 'publish_request',
  title: 'Publish the grant’s funding request',
  description: `Publish what the grant is for and what it may buy, so donors can find, check and fund it. Give the title, the full specification as text, how many minutes donors have to fund it, how many minutes the lab then has to spend it, and the plan: up to four lines of provider, model and number of calls. Each line is priced live, and the budget is the exact sum, so there is nothing to compute yourself. The plan becomes the spending limit: later paid calls outside it are refused. Posts one message from the lab’s account (a small HBAR fee) and moves no USDC. ${REFUSALS_ARE_RESULTS}`,
  kind: 'post',
  input: z.object({
    grant_id: grantId,
    title: z.string().min(1).max(80).describe('A short title donors will see'),
    spec: z.string().min(1).max(20_000).describe('The full specification of the work, as text'),
    spec_uri: z
      .string()
      .min(1)
      .max(200)
      .optional()
      .describe(
        'Where the specification is published, if it is; otherwise one is made from its hash',
      ),
    fund_within_minutes: z.number().int().min(1).max(10_080),
    spend_within_minutes: z
      .number()
      .int()
      .min(1)
      .max(43_200)
      .describe('Minutes after the funding deadline that the lab has to spend the grant'),
    plan: z.array(planLine).min(1).max(4),
  }),
  textFields: ['spec'],
  run: async (input, { backend, config, now }) => {
    const spec = await storedText(config.dataDir, String(input.spec))
    const startSeconds = Math.floor(now().getTime() / 1000)
    const fundBy = startSeconds + Number(input.fund_within_minutes) * 60
    const published = await backend.postRequest({
      grantId: String(input.grant_id),
      title: String(input.title),
      specUri: typeof input.spec_uri === 'string' ? input.spec_uri : spec.uri,
      specHash: spec.hash,
      fundBy,
      spendBy: fundBy + Number(input.spend_within_minutes) * 60,
      plan: input.plan as z.infer<typeof planLine>[],
    })
    const { message } = published
    return {
      data: {
        grantId: message.grantId,
        account: message.account,
        budgetUsdc: formatUsdc(BigInt(message.budget)),
        plan: message.plan.map((line) => ({
          provider: line.provider,
          model: line.model,
          calls: line.calls,
          unitPriceUsdc: formatUsdc(BigInt(line.unitPrice)),
        })),
        specHash: message.specHash,
        fundBy: new Date(message.fundBy * 1000).toISOString(),
        spendBy: new Date(message.spendBy * 1000).toISOString(),
        sequenceNumber: published.sequenceNumber,
      },
      transactions: [transaction('grant.request message', published.txId)],
    }
  },
}

const waitForFunding: ToolSpec = {
  name: 'wait_for_funding',
  title: 'Wait until a grant is funded',
  description: `Wait, in this one call, until donors have funded the grant fully or the wait runs out, then return the grant’s state. Use it after publish_request instead of checking again and again. settled true means the grant left the open state: active means you may spend, expired means funding did not arrive in time. settled false means the wait ran out while the grant was still open. Free and read-only. ${REFUSALS_ARE_RESULTS}`,
  kind: 'read',
  input: z.object({
    grant_id: grantId,
    wait_seconds: z
      .number()
      .int()
      .min(0)
      .optional()
      .describe('How long to wait at most; capped by the owner’s setting'),
  }),
  run: async (input, { backend, config }) => {
    const asked =
      typeof input.wait_seconds === 'number' ? input.wait_seconds : config.waitMaxSeconds
    const seconds = Math.min(asked, config.waitMaxSeconds)
    const wait = await backend.waitForFunding(String(input.grant_id), seconds * 1000)
    return {
      data: {
        ...viewData(wait.view),
        settled: wait.settled,
        waitedSeconds: Math.round(wait.waitedMs / 1000),
      },
    }
  },
}

const paidCall: ToolSpec = {
  name: 'paid_call',
  title: 'Make one paid model call from a grant',
  description: `Send one prompt to one model of a provider in the grant’s plan and get the answer, paid in USDC from the active grant. You must give max_usdc, the most this call may cost; a higher price is refused before anything is paid. The policy signer also refuses a call outside the plan, above the plan’s price or the budget left (signer_refused, with its reason). Costs the quoted price, usually the plan’s unit price. Returns the answer, the amount and the payment transaction; keep the transaction ID for check_receipt. ${REFUSALS_ARE_RESULTS}`,
  kind: 'spend',
  input: z.object({
    grant_id: grantId,
    provider: providerName,
    model,
    prompt: z.string().min(1).max(50_000).describe('The whole task; the model sees nothing else'),
    max_usdc: z.string().describe('The most this call may cost, in USDC, like "0.01"'),
    max_tokens: z
      .number()
      .int()
      .min(1)
      .max(4096)
      .optional()
      .describe('Longest answer, default 256'),
    template: z.string().min(1).optional().describe('Prompt template, default chatml'),
  }),
  textFields: ['prompt'],
  spendCap: (input) => usdcInput(String(input.max_usdc), 'max_usdc'),
  run: async (input, { backend }) => {
    const result = await backend.grantCall({
      grantId: String(input.grant_id),
      providerName: String(input.provider),
      maxAmount: usdcInput(String(input.max_usdc), 'max_usdc'),
      request: promptRequest(input),
    })
    return {
      data: {
        answer: result.answer,
        paidUsdc: formatUsdc(result.amount),
        payTo: result.payTo,
        grantId: result.grantId,
        reqHash: result.reqHash,
        resHash: result.resHash,
        warning: result.warning ? `${result.warning.reason}: ${result.warning.detail}` : null,
      },
      transactions: [transaction('payment for this call', result.transactionId)],
      spent: result.amount,
    }
  },
}

const postResult: ToolSpec = {
  name: 'post_result',
  title: 'Publish the grant’s result',
  description: `Publish the finished result of the work for a grant this lab opened, so donors can see what their money bought. Give the result as text; its hash is computed here. After this the grant can no longer spend, so call it once, at the end. Posts one message from the lab’s account (a small HBAR fee) and moves no USDC. ${REFUSALS_ARE_RESULTS}`,
  kind: 'post',
  input: z.object({
    grant_id: grantId,
    result: z.string().min(1).max(50_000).describe('The result of the work, as text'),
    result_uri: z
      .string()
      .min(1)
      .max(200)
      .optional()
      .describe('Where the result is published, if it is; otherwise one is made from its hash'),
  }),
  textFields: ['result'],
  run: async (input, { backend, config }) => {
    const stored = await storedText(config.dataDir, String(input.result))
    const published = await backend.postResult({
      grantId: String(input.grant_id),
      resultUri: typeof input.result_uri === 'string' ? input.result_uri : stored.uri,
      resultHash: stored.hash,
    })
    return {
      data: {
        grantId: published.message.grantId,
        resultUri: published.message.resultUri,
        resultHash: published.message.resultHash,
        sequenceNumber: published.sequenceNumber,
      },
      transactions: [transaction('grant.result message', published.txId)],
    }
  },
}

const checkReceipt: ToolSpec = {
  name: 'check_receipt',
  title: 'Check a paid call’s receipt',
  description: `Check that the provider posted a usage receipt for one paid call, and that it matches what was sent, received and paid. Give the payment transaction ID from paid_call. matched means it agrees; mismatched names the fields that differ; missing means no receipt yet (providers may post a little later); unreadable means the log held messages that could not be read. Free and read-only on the ledger; it never moves money. ${REFUSALS_ARE_RESULTS}`,
  kind: 'read',
  input: z.object({
    transaction_id: z
      .string()
      .regex(
        /^0\.0\.[1-9][0-9]*-[0-9]{1,19}-[0-9]{9}$/,
        'a transaction ID like 0.0.123-1700000000-000000000',
      ),
    after_sequence: z.number().int().min(0).optional(),
  }),
  run: async (input, { backend }) => {
    const transactionId = String(input.transaction_id)
    const after = typeof input.after_sequence === 'number' ? input.after_sequence : 0
    const check = await backend.checkReceipt(transactionId, after)
    return {
      data: {
        transactionId,
        status: check.status,
        mismatches: check.mismatches,
        sequenceNumber: check.sequenceNumber,
      },
      transactions: [transaction('the paid call checked', transactionId)],
    }
  },
}

export const labTools: readonly ToolSpec[] = [
  quoteProvider,
  openGrant,
  publishRequest,
  grantStatusTool,
  waitForFunding,
  paidCall,
  postResult,
  checkReceipt,
]
