import { createHash } from 'node:crypto'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { formatUsdc, type GrantView, readReport, ToolsError } from '@probono/tools'
import { z } from 'zod'
import { applicationTools } from './application-tools.ts'
import type { Backend } from './backend.ts'
import type { ServerConfig } from './config.ts'
import {
  afterSequence,
  grantId,
  isoOfSeconds,
  maxUsdc,
  model,
  noInput,
  providerName,
  question,
  REFUSALS_ARE_RESULTS,
  warningText,
} from './fields.ts'
import { jobTools } from './job-tools.ts'
import { transaction } from './results.ts'
import { defineTool, InputError, promptRequest, type ToolSpec, usdcInput } from './tools.ts'

function viewData(view: GrantView) {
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
    fundBy: view.terms ? isoOfSeconds(view.terms.fundBy) : null,
    spendBy: view.terms ? isoOfSeconds(view.terms.spendBy) : null,
  }
}

async function storedText(dataDir: string, text: string) {
  const hash = createHash('sha256').update(text).digest('hex')
  const directory = join(dataDir, 'texts')
  await mkdir(directory, { recursive: true, mode: 0o700 })
  await writeFile(join(directory, `${hash}.md`), text, { mode: 0o600 })
  return { hash, uri: `urn:sha256:${hash}` }
}

export const grantStatusTool = defineTool({
  name: 'grant_status',
  title: 'Read a grant’s state',
  description: `Read one research grant’s current state from the policy signer, which works it out from the public ledger: awaiting_request, open (collecting donations), active (funded, the lab may spend), expired (not funded in time) or closed. Also returns the budget, how much is funded and spent, the funding gap and both deadlines. Free and read-only; use it whenever you need to know where a grant stands. ${REFUSALS_ARE_RESULTS}`,
  kind: 'read',
  input: z.object({ grant_id: grantId }),
  run: async (input, { backend }) => ({
    data: viewData(await backend.grantStatus(input.grant_id)),
  }),
})

const quoteProvider = defineTool({
  name: 'quote_provider',
  title: 'Price one call from a provider',
  description: `Ask a provider of AI model calls what one call to one model costs, in USDC. A provider charges one price per model. Use it to price the work before opening a grant: the grant’s budget is calls × this price for each line of the plan. Free: nothing is paid and nothing is posted. Refusals such as name_unresolved or provider_not_active mean this provider cannot be used. ${REFUSALS_ARE_RESULTS}`,
  kind: 'read',
  input: z.object({ provider: providerName, model }),
  run: async (input, { backend }) => {
    const price = await backend.priceOf(input.provider, input.model)
    return {
      data: {
        provider: input.provider,
        model: input.model,
        unitPriceUsdc: formatUsdc(price.unitPrice),
        payTo: price.account,
      },
    }
  },
})

const openGrant = defineTool({
  name: 'open_grant',
  title: 'Open a new grant account',
  description: `Open a new research grant: the policy signer creates a Hedera account whose key is shared between the policy signer and a new key kept on this machine, so money in it can only be spent within the plan you publish next. Use it once per piece of work, before publish_request. It moves no USDC; the signer pays the account fee. Returns the grant ID and account. ${REFUSALS_ARE_RESULTS}`,
  kind: 'post',
  input: noInput,
  run: async (_input, { backend }) => {
    const opened = await backend.openGrant()
    return {
      data: { grantId: opened.grantId, account: opened.accountId },
      transactions: [transaction('grant account creation', opened.transactionId)],
    }
  },
})

const planLine = z.object({
  provider: providerName,
  model,
  calls: z.number().int().min(1).max(1000).describe('How many calls of this model the work needs'),
})

const publishRequest = defineTool({
  name: 'publish_request',
  title: 'Publish the grant’s funding request',
  description: `Publish what the grant is for and what it may buy, so donors can find, check and fund it. Give the title, the full specification as text, how many minutes donors have to fund it, how many minutes the lab then has to spend it, and the plan: up to four lines of provider, model and number of calls. Each line is priced live, and the budget is the exact sum, so there is nothing to compute yourself. When the owner has set the platform API, the specification is first uploaded there and its public address and hash are published; if that upload fails, nothing is posted. The plan becomes the spending limit: later paid calls outside it are refused. Posts one message from the lab’s account (a small HBAR fee) and moves no USDC. ${REFUSALS_ARE_RESULTS}`,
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
    const spec = await storedText(config.dataDir, input.spec)
    const hosted =
      config.platformUrl !== null && input.spec_uri === undefined
        ? await backend.upload('spec', input.grant_id, new TextEncoder().encode(input.spec))
        : null
    const fundBy = Math.floor(now().getTime() / 1000) + input.fund_within_minutes * 60
    const published = await backend.postRequest({
      grantId: input.grant_id,
      title: input.title,
      specUri: hosted?.url ?? input.spec_uri ?? spec.uri,
      specHash: hosted?.sha256 ?? spec.hash,
      fundBy,
      spendBy: fundBy + input.spend_within_minutes * 60,
      plan: input.plan,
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
        fundBy: isoOfSeconds(message.fundBy),
        spendBy: isoOfSeconds(message.spendBy),
        sequenceNumber: published.sequenceNumber,
      },
      transactions: [transaction('grant.request message', published.txId)],
    }
  },
})

const waitForFunding = defineTool({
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
    const seconds = Math.min(input.wait_seconds ?? config.waitMaxSeconds, config.waitMaxSeconds)
    const wait = await backend.waitForFunding(input.grant_id, seconds * 1000)
    return {
      data: {
        ...viewData(wait.view),
        settled: wait.settled,
        waitedSeconds: Math.round(wait.waitedMs / 1000),
      },
    }
  },
})

const paidCall = defineTool({
  name: 'paid_call',
  title: 'Make one paid model call from a grant',
  description: `Send one prompt to one model of a provider in the grant’s plan and get the answer, paid in USDC from the active grant. You must give max_usdc, the most this call may cost; a higher price is refused before anything is paid. The policy signer also refuses a call outside the plan, above the plan’s price or the budget left (signer_refused, with its reason). Costs the quoted price, usually the plan’s unit price. Returns the answer, the amount and the payment transaction; keep the transaction ID for check_receipt. ${REFUSALS_ARE_RESULTS}`,
  kind: 'spend',
  asset: 'usdc',
  input: z.object({ grant_id: grantId, ...question, max_usdc: maxUsdc }),
  textFields: ['prompt'],
  spendCap: (input) => usdcInput(input.max_usdc, 'max_usdc'),
  run: async (input, { backend, limit, moved }) => {
    const result = await backend.grantCall({
      grantId: input.grant_id,
      providerName: input.provider,
      maxAmount: limit,
      request: promptRequest(input),
    })
    moved(result.amount)
    return {
      data: {
        answer: result.answer,
        paidUsdc: formatUsdc(result.amount),
        payTo: result.payTo,
        grantId: result.grantId,
        reqHash: result.reqHash,
        resHash: result.resHash,
        warning: warningText(result.warning),
      },
      transactions: [transaction('payment for this call', result.transactionId)],
    }
  },
})

async function reportResult(config: ServerConfig, backend: Backend, grant: string) {
  if (!config.platformUrl && !config.resultBaseUrl) {
    throw new ToolsError(
      'config_invalid',
      'neither PROBONO_PLATFORM_API_URL nor PROBONO_RESULT_BASE_URL is set, so the report has no public address',
    )
  }
  let report: Awaited<ReturnType<typeof readReport>>
  try {
    report = await readReport(config.reportsDir, grant)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    throw new InputError(`there is no report for ${grant} yet; call build_report first`)
  }
  if (config.platformUrl) {
    const hosted = await backend.upload('report', grant, report.content)
    return { hash: hosted.sha256, uri: hosted.url, bytes: report.bytes }
  }
  return { hash: report.sha256, uri: `${config.resultBaseUrl}/${grant}.html`, bytes: report.bytes }
}

const postResult = defineTool({
  name: 'post_result',
  title: 'Publish the grant’s result',
  description: `Publish the finished result of the work for a grant this lab opened, so donors can see what their money bought. Either set from_report true to publish the report that build_report wrote for this grant (when the owner has set the platform API it is uploaded there first and the address the upload returns is published, and if the upload fails nothing is posted; otherwise its address is built from the owner's base URL and the grant ID; its hash is the hash of the report's bytes), or give the result as text, whose hash is computed here. After this the grant can no longer spend, so call it once, at the end. Posts one message from the lab’s account (a small HBAR fee) and moves no USDC. ${REFUSALS_ARE_RESULTS}`,
  kind: 'post',
  input: z.object({
    grant_id: grantId,
    result: z
      .string()
      .min(1)
      .max(50_000)
      .optional()
      .describe('The result of the work, as text; leave out when from_report is true'),
    result_uri: z
      .string()
      .min(1)
      .max(200)
      .optional()
      .describe('Where a text result is published, if it is; otherwise one is made from its hash'),
    from_report: z
      .boolean()
      .optional()
      .describe('Publish the report build_report wrote for this grant instead of a text result'),
  }),
  textFields: ['result'],
  run: async (input, { backend, config }) => {
    if (
      input.from_report === true &&
      (input.result !== undefined || input.result_uri !== undefined)
    )
      throw new InputError('give either from_report or a result, not both')
    let published: Awaited<ReturnType<Backend['postResult']>>
    let bytes: number | null = null
    if (input.from_report === true) {
      const report = await reportResult(config, backend, input.grant_id)
      bytes = report.bytes
      published = await backend.postResult({
        grantId: input.grant_id,
        resultUri: report.uri,
        resultHash: report.hash,
      })
    } else {
      if (input.result === undefined) throw new InputError('give a result, or set from_report true')
      const stored = await storedText(config.dataDir, input.result)
      published = await backend.postResult({
        grantId: input.grant_id,
        resultUri: input.result_uri ?? stored.uri,
        resultHash: stored.hash,
      })
    }
    return {
      data: {
        grantId: published.message.grantId,
        resultUri: published.message.resultUri,
        resultHash: published.message.resultHash,
        ...(bytes === null ? {} : { reportBytes: bytes }),
        sequenceNumber: published.sequenceNumber,
      },
      transactions: [transaction('grant.result message', published.txId)],
    }
  },
})

const checkReceipt = defineTool({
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
    after_sequence: afterSequence,
  }),
  run: async (input, { backend }) => {
    const check = await backend.checkReceipt(input.transaction_id, input.after_sequence)
    return {
      data: {
        transactionId: input.transaction_id,
        status: check.status,
        mismatches: check.mismatches,
        sequenceNumber: check.sequenceNumber,
      },
      transactions: [transaction('the paid call checked', input.transaction_id)],
    }
  },
})

export const labTools: readonly ToolSpec[] = [
  quoteProvider,
  openGrant,
  publishRequest,
  grantStatusTool,
  waitForFunding,
  paidCall,
  postResult,
  checkReceipt,
  ...jobTools,
  ...applicationTools,
]
