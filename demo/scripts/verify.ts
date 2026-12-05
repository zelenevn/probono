import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { parseArgs } from 'node:util'
import { config, readTopic } from '@probono/shared'
import {
  formatHbar,
  formatUsdc,
  jobRows,
  loadJob,
  loadRecords,
  loadTreasuryPolicy,
  lookupSwap,
  plannedCalls,
  policyHash,
  readGrantLedger,
  readReportInputs,
  renderReport,
  sha256Hex,
} from '@probono/tools'
import { accountHoldings, treasuryPolicyFile } from './donor-agent.ts'
import { mirrorRecords } from './journal.ts'
import { reportServer } from './serve.ts'
import {
  demoRoot,
  type Env,
  getJson,
  indexerUrl,
  mirrorUrl,
  need,
  recordsDir,
  reportsDir,
  signerUrl,
  stackEnv,
  waitFor,
} from './stack.ts'

export type Check = { name: string; ok: boolean; detail: string }

type IndexedPayment = { txId: string; status: string }

const hashscanLink = /https:\/\/hashscan\.io\/testnet\/transaction\/(0\.0\.[0-9]+-[0-9]+-[0-9]+)/g

export function linkedTransactions(html: string): string[] {
  return [...new Set([...html.matchAll(hashscanLink)].map((match) => match[1] ?? ''))].sort()
}

function sameSet(left: readonly string[], right: readonly string[]): boolean {
  const a = [...new Set(left)].sort()
  const b = [...new Set(right)].sort()
  return a.length === b.length && a.every((value, index) => value === b[index])
}

async function mirrorResult(transactionId: string): Promise<string> {
  const answer = await getJson<{ transactions?: { result?: string }[] }>(
    `${mirrorUrl}/api/v1/transactions/${transactionId}`,
  )
  return answer.transactions?.[0]?.result ?? 'not found'
}

export type VerifyOptions = { full: boolean; waitClose: boolean }

export async function verifyGrant(env: Env, grantId: string, options: VerifyOptions) {
  const checks: Check[] = []
  const check = (name: string, ok: boolean, detail: string) => checks.push({ name, ok, detail })
  const job = await loadJob(demoRoot)
  const ledger = await readGrantLedger(signerUrl, grantId)
  const paymentIds = ledger.payments.map((entry) => entry.transactionId)
  const planned = plannedCalls(job)
  if (options.full) {
    check(
      'settled payments equal the plan',
      paymentIds.length === planned,
      `${paymentIds.length} of ${planned}`,
    )
    check(
      'spent equals the budget',
      ledger.spent === ledger.budget,
      `spent ${formatUsdc(ledger.spent)}, budget ${formatUsdc(ledger.budget)} USDC`,
    )
  } else {
    check(
      'fewer payments than planned',
      paymentIds.length < planned,
      `${paymentIds.length} of ${planned}`,
    )
  }
  check(
    'budget equals calls × unit price',
    ledger.plan.length === 1 &&
      ledger.plan[0]?.calls === planned &&
      ledger.budget === BigInt(planned) * (ledger.plan[0]?.unitPrice ?? -1n),
    `${ledger.plan[0]?.calls} × ${formatUsdc(ledger.plan[0]?.unitPrice ?? 0n)} = ${formatUsdc(ledger.budget)} USDC`,
  )
  const html = await readFile(join(reportsDir, `${grantId}.html`)).catch(() => null)
  if (!html) {
    check('a report was built', false, `no report for ${grantId} in ${reportsDir}`)
    return { grantId, account: ledger.account, state: ledger.state, checks, passed: false }
  }
  const reportHash = sha256Hex(html)
  const feed = await readTopic({ topicId: need(env, 'REQUEST_FEED_TOPIC_ID'), fromSequence: 1 })
  const result = feed.messages.find(
    (entry) => entry.message.type === 'grant.result' && entry.message.grantId === grantId,
  )?.message as { resultUri: string; resultHash: string } | undefined
  check('a result is posted', result !== undefined, result?.resultUri ?? 'none')
  check('the posted hash is the report file’s hash', result?.resultHash === reportHash, reportHash)
  if (result) {
    const server = await reportServer().catch(() => null)
    try {
      const fetched = Buffer.from(await (await fetch(result.resultUri)).arrayBuffer())
      check(
        'the bytes at the posted address have the posted hash',
        sha256Hex(fetched) === result.resultHash,
        `${fetched.length} bytes`,
      )
    } catch (error) {
      check('the bytes at the posted address have the posted hash', false, String(error))
    } finally {
      server?.close()
    }
  }
  const linked = linkedTransactions(html.toString('utf8'))
  check(
    'the report links exactly the grant’s payments',
    sameSet(linked, paymentIds),
    `${linked.length} linked`,
  )
  const results = await Promise.all(linked.map(async (id) => [id, await mirrorResult(id)] as const))
  const failed = results.filter(([, status]) => status !== 'SUCCESS')
  check(
    'every linked payment is SUCCESS on the Mirror Node',
    failed.length === 0,
    failed.length ? JSON.stringify(failed) : `${results.length} SUCCESS`,
  )
  const receipts = await readTopic({ topicId: need(env, 'RECEIPT_LOG_TOPIC_ID'), fromSequence: 1 })
  const receiptIds = new Set(
    receipts.messages.flatMap((entry) =>
      entry.message.type === 'usage.receipt' ? [entry.message.txId] : [],
    ),
  )
  const { records } = await loadRecords(recordsDir, paymentIds)
  const unmatched = records.filter(
    (record) => record.receipt?.status !== 'matched' || !receiptIds.has(record.transactionId),
  )
  check(
    'every payment has a matching receipt from the gateway',
    unmatched.length === 0 && records.length === paymentIds.length,
    `${records.length - unmatched.length} of ${paymentIds.length} matched`,
  )
  const indexed = await waitFor(
    'the indexer to list every payment as matched',
    async () => {
      const answer = await getJson<{ payments: IndexedPayment[] }>(
        `${indexerUrl}/grants/${grantId}/payments`,
      )
      const ok =
        sameSet(
          answer.payments.map((entry) => entry.txId),
          paymentIds,
        ) && answer.payments.every((entry) => entry.status === 'matched')
      return ok ? answer.payments : undefined
    },
    6 * 60_000,
    15_000,
  ).catch(() => null)
  check(
    'the indexer lists the same payments, all matched',
    indexed !== null,
    indexed ? `${indexed.length} matched` : 'not within 6 minutes',
  )
  const inputs = await readReportInputs(reportsDir, grantId)
  const rebuilt = renderReport({
    job,
    grant: inputs.grant,
    records: (await loadRecords(recordsDir, inputs.transactionIds)).records,
    attempts: inputs.attempts,
    settled: inputs.settled,
    uncheckedReceipts: inputs.uncheckedReceipts,
  })
  check(
    'a second build from the same inputs is byte-identical',
    Buffer.from(rebuilt, 'utf8').equals(html),
    sha256Hex(rebuilt),
  )
  const rows = jobRows(job, records, inputs.attempts)
  const parsed = rows.rows.filter((row) => row.extraction).length
  const unparsed = rows.rows.filter((row) => !row.extraction && row.answered).length
  if (options.waitClose) {
    const closed = await waitFor(
      'the signer to close the grant',
      async () => {
        const view = await readGrantLedger(signerUrl, grantId)
        return view.state === 'closed' ? view : undefined
      },
      10 * 60_000,
      10_000,
    ).catch(() => null)
    const unspent = ledger.accepted - ledger.spent
    check(
      'the signer closed the grant and returned the unspent amount',
      closed !== null && closed.refunded === unspent,
      closed
        ? `returned ${formatUsdc(closed.refunded)} of ${formatUsdc(unspent)} USDC unspent`
        : 'not closed within 10 minutes',
    )
  }
  return {
    grantId,
    account: ledger.account,
    budgetUsdc: formatUsdc(ledger.budget),
    spentUsdc: formatUsdc(ledger.spent),
    reportSha256: reportHash,
    resultUri: result?.resultUri ?? null,
    payments: paymentIds,
    extractions: { parsed, unparsed, withoutAnswer: rows.rows.length - parsed - unparsed },
    synthesis: rows.synthesis?.answered?.transactionId ?? null,
    checks,
    passed: checks.every((entry) => entry.ok),
  }
}

export type DonorAgentFacts = {
  donorUsdcBefore: bigint
  requestSequence: number
  labExit: number | null
  donorExit: number | null
}

function consensusKey(timestamp: string): bigint {
  const [seconds = '0', nanos = '0'] = timestamp.split('.')
  return BigInt(seconds) * 1_000_000_000n + BigInt(nanos.padEnd(9, '0'))
}

export type GiftFacts = {
  result: string | undefined
  payer: string
  donor: string
  giftTime: string | undefined
  swapTime: string | undefined
  amount: bigint
  budget: bigint
  fromDonor: bigint[]
  toGrant: bigint[]
}

export function giftOk(facts: GiftFacts): boolean {
  const after =
    facts.swapTime !== undefined &&
    facts.giftTime !== undefined &&
    consensusKey(facts.giftTime) > consensusKey(facts.swapTime)
  return (
    facts.result === 'SUCCESS' &&
    facts.payer === facts.donor &&
    after &&
    facts.amount === facts.budget &&
    facts.fromDonor.length === 1 &&
    facts.fromDonor[0] === -facts.budget &&
    facts.toGrant.length === 1 &&
    facts.toGrant[0] === facts.budget
  )
}

export function passedAll(checks: readonly Check[]): boolean {
  return checks.every((entry) => entry.ok)
}

export async function verifyDonorAgent(env: Env, grantId: string, facts: DonorAgentFacts) {
  const checks: Check[] = []
  const check = (name: string, ok: boolean, detail: string) => checks.push({ name, ok, detail })
  const donor = need(env, 'DONOR_ACCOUNT_ID')
  const ledger = await readGrantLedger(signerUrl, grantId)
  const budget = ledger.budget
  check(
    'the donor’s USDC before the run was below the budget',
    facts.donorUsdcBefore < budget,
    `${formatUsdc(facts.donorUsdcBefore)} USDC held, budget ${formatUsdc(budget)} USDC`,
  )
  const policy = await loadTreasuryPolicy(treasuryPolicyFile)
  const trackedHash = policyHash(policy)
  const feed = await readTopic({
    topicId: need(env, 'REQUEST_FEED_TOPIC_ID'),
    fromSequence: facts.requestSequence,
  })
  const byDonor = feed.messages.filter((entry) => entry.payer === donor)
  const decisions = byDonor.flatMap((entry) =>
    entry.message.type === 'treasury.decision' ? [entry.message] : [],
  )
  const approved = decisions.filter(
    (decision) =>
      decision.verdict === 'approved' &&
      (decision.action === 'full' || decision.action === 'partial'),
  )
  const decision = approved.length === 1 ? approved[0] : undefined
  check(
    'the donor published one approved treasury.decision for a swap',
    decision !== undefined,
    `${approved.length} approved swap decisions of ${decisions.length} decisions${decision ? `: ${decision.decisionId}` : ''}`,
  )
  check(
    'its policy hash is the hash of the tracked policy file',
    decision?.policyHash === trackedHash,
    `${decision?.policyHash ?? 'none'} vs ${trackedHash} (${treasuryPolicyFile})`,
  )
  const swaps = byDonor.flatMap((entry) =>
    entry.message.type === 'treasury.swap' && entry.message.decisionId === decision?.decisionId
      ? [entry.message]
      : [],
  )
  const swap = swaps.length === 1 ? swaps[0] : undefined
  check(
    'one treasury.swap names that decision',
    swap !== undefined,
    `${swaps.length} treasury.swap for ${decision?.decisionId ?? 'no decision'}`,
  )
  let swapTime: string | undefined
  if (decision && swap) {
    const minOut =
      (BigInt(decision.quote.usdcOut) * (10_000n - BigInt(decision.slippageLimit))) / 10_000n
    const outcome = await lookupSwap(swap.txId, donor, 0n).catch((error: unknown) => ({
      found: false as const,
      error: String(error),
    }))
    const success = outcome.found && outcome.result === 'SUCCESS'
    check(
      'the Mirror Node shows the swap as SUCCESS',
      success,
      `${swap.txId}: ${outcome.found ? outcome.result : 'not found'}`,
    )
    const credited = outcome.found ? outcome.usdcOut : 0n
    check(
      'the USDC credited to the donor is at least the decision’s minimum',
      success && credited >= minOut && swap.minOut === minOut.toString(),
      `credited ${formatUsdc(credited)} USDC, minimum ${formatUsdc(minOut)} USDC (treasury.swap states ${formatUsdc(BigInt(swap.minOut))})`,
    )
    const records = await mirrorRecords(swap.txId)
    const parent = records.find((record) => record.nonce === 0)
    swapTime = parent?.consensus_timestamp
    const net = (parent?.transfers ?? [])
      .filter((entry) => entry.account === donor)
      .reduce((sum, entry) => sum + BigInt(entry.amount), 0n)
    const spent = -net - BigInt(parent?.charged_tx_fee ?? 0)
    check(
      'the HBAR spent is at most maxSwapHbar',
      spent > 0n && spent <= policy.maxSwap && spent === BigInt(swap.hbarIn),
      `${formatHbar(spent)} HBAR swapped (fee ${formatHbar(BigInt(parent?.charged_tx_fee ?? 0))}), limit ${formatHbar(policy.maxSwap)}`,
    )
  }
  const fundings = feed.messages.flatMap((entry) =>
    entry.message.type === 'grant.funding' && entry.message.grantId === grantId
      ? [{ payer: entry.payer, message: entry.message }]
      : [],
  )
  const funding = fundings.length === 1 ? fundings[0] : undefined
  let giftPassed = false
  let giftDetail = `${fundings.length} grant.funding messages`
  if (funding) {
    const records = await mirrorRecords(funding.message.txId)
    const parent = records.find((record) => record.nonce === 0)
    const usdc = (parent?.token_transfers ?? []).filter(
      (entry) => entry.token_id === config.usdc.tokenId,
    )
    const fromDonor = usdc.filter((entry) => entry.account === donor)
    const toGrant = usdc.filter((entry) => entry.account === ledger.account)
    giftPassed = giftOk({
      result: parent?.result,
      payer: funding.payer,
      donor,
      giftTime: parent?.consensus_timestamp,
      swapTime,
      amount: BigInt(funding.message.amount),
      budget,
      fromDonor: fromDonor.map((entry) => BigInt(entry.amount)),
      toGrant: toGrant.map((entry) => BigInt(entry.amount)),
    })
    giftDetail = `${funding.message.txId} at ${parent?.consensus_timestamp ?? '?'} after the swap at ${swapTime ?? '?'}: ${formatUsdc(-BigInt(fromDonor[0]?.amount ?? 0))} USDC from ${donor} to ${ledger.account}, budget ${formatUsdc(budget)}`
  }
  check(
    'the gift came after the swap, from the donor, for exactly the budget',
    giftPassed,
    giftDetail,
  )
  const held = await accountHoldings(donor)
  check(
    'the donor’s HBAR after the run is at least the reserve',
    held.tinybar >= policy.minReserve,
    `${formatHbar(held.tinybar)} HBAR, reserve ${formatHbar(policy.minReserve)}`,
  )
  check(
    'both agents exited 0',
    facts.labExit === 0 && facts.donorExit === 0,
    `lab ${facts.labExit}, donor ${facts.donorExit}`,
  )
  return {
    decisionId: decision?.decisionId ?? null,
    swapTransaction: swap?.txId ?? null,
    giftTransaction: funding?.message.txId ?? null,
    donorHbarAfter: formatHbar(held.tinybar),
    checks,
    passed: passedAll(checks),
  }
}

if (import.meta.main) {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      partial: { type: 'boolean' },
      'wait-close': { type: 'boolean' },
      donor: { type: 'string', default: 'cli' },
      evidence: { type: 'string' },
    },
  })
  const grantId = positionals[0]
  if (!grantId)
    throw new Error(
      'usage: npm run verify -- <grant id> [--partial] [--wait-close] [--donor agent --evidence <run file>]',
    )
  const env = await stackEnv()
  const outcome = await verifyGrant(env, grantId, {
    full: values.partial !== true,
    waitClose: values['wait-close'] === true,
  })
  let passed = outcome.passed
  let donorAgent: Awaited<ReturnType<typeof verifyDonorAgent>> | null = null
  if (values.donor === 'agent') {
    if (!values.evidence) throw new Error('--donor agent needs --evidence <run file>')
    const evidence = JSON.parse(await readFile(values.evidence, 'utf8')) as {
      donorUsdcBefore: string
      request: { sequence: number }
      labExitCode: number | null
      donorExitCode: number | null
    }
    donorAgent = await verifyDonorAgent(env, grantId, {
      donorUsdcBefore: BigInt(evidence.donorUsdcBefore),
      requestSequence: evidence.request.sequence,
      labExit: evidence.labExitCode,
      donorExit: evidence.donorExitCode,
    })
    passed = passed && donorAgent.passed
  }
  process.stdout.write(`${JSON.stringify({ ...outcome, donorAgent, passed }, null, 2)}\n`)
  process.exitCode = passed ? 0 : 1
}
