import { type ChildProcess, spawn } from 'node:child_process'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { parseArgs } from 'node:util'
import { config, readTopic } from '@probono/shared'
import {
  formatHbar,
  formatUsdc,
  loadJob,
  loadTreasuryPolicy,
  plannedCalls,
  quoteHbarIn,
  readGrantLedger,
} from '@probono/tools'
import {
  accountHoldings,
  donorAgentEnv,
  returnDonorUsdc,
  runDonorScript,
  sessionHbarCeiling,
  treasuryPolicyFile,
} from './donor-agent.ts'
import {
  demoBudget,
  type PoolStatus,
  poolStatus,
  RUN_MAX_DEVIATION_BPS,
  rebalance,
} from './pool.ts'
import { reportServer } from './serve.ts'
import {
  defaultResultBaseUrl,
  demoRoot,
  donorEnv,
  type Env,
  getJson,
  indexerUrl,
  labEnv,
  mandateFile,
  mirrorUrl,
  need,
  redact,
  repoRoot,
  runLabScript,
  runsDir,
  secretsOf,
  signerUrl,
  sleep,
  stackEnv,
  stateDir,
  taskFile,
  toolsBin,
  waitFor,
} from './stack.ts'
import { buildTimeline, timelineCheck } from './timeline.ts'
import { verifyDonorAgent, verifyGrant } from './verify.ts'

type Finished = { code: number | null; stdout: string; stderr: string }

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function started(
  args: string[],
  env: Env,
  secrets: readonly string[],
  echo: string,
): { child: ChildProcess; finished: Promise<Finished> } {
  const child = spawn(process.execPath, args, {
    cwd: repoRoot,
    env: { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '', ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  const finished = new Promise<Finished>((done, fail) => {
    let stdout = ''
    let stderr = ''
    child.stdout?.on('data', (chunk: Buffer) => {
      stdout += chunk.toString()
    })
    child.stderr?.on('data', (chunk: Buffer) => {
      stderr += chunk.toString()
      for (const line of redact(chunk.toString(), secrets).trimEnd().split('\n')) {
        process.stdout.write(`  [${echo}] ${line}\n`)
      }
    })
    child.on('error', fail)
    child.on('close', (code) =>
      done({ code, stdout: redact(stdout, secrets), stderr: redact(stderr, secrets) }),
    )
  })
  return { child, finished }
}

function run(
  args: string[],
  env: Env,
  secrets: readonly string[],
  echo: string,
): Promise<Finished> {
  return started(args, env, secrets, echo).finished
}

async function balances(accounts: Record<string, string>) {
  const entries = await Promise.all(
    Object.entries(accounts).map(async ([name, id]) => {
      const answer = await getJson<{
        balance: { balance: number; tokens: { token_id: string; balance: number }[] }
      }>(`${mirrorUrl}/api/v1/accounts/${id}`)
      const usdc =
        answer.balance.tokens.find((token) => token.token_id === config.usdc.tokenId)?.balance ?? 0
      return [name, { account: id, tinybar: answer.balance.balance, usdcUnits: usdc }] as const
    }),
  )
  return Object.fromEntries(entries)
}

async function newRequest(env: Env, labAccount: string, title: string, after: number) {
  const feed = await readTopic({
    topicId: need(env, 'REQUEST_FEED_TOPIC_ID'),
    fromSequence: after + 1,
  })
  const entry = feed.messages.find(
    (item) =>
      item.message.type === 'grant.request' &&
      item.message.title === title &&
      item.payer === labAccount,
  )
  if (entry?.message.type !== 'grant.request') return undefined
  return {
    grantId: entry.message.grantId,
    budget: BigInt(entry.message.budget),
    sequence: entry.sequenceNumber,
  }
}

async function lastSequence(env: Env): Promise<number> {
  const feed = await readTopic({ topicId: need(env, 'REQUEST_FEED_TOPIC_ID'), fromSequence: 1 })
  return feed.messages.reduce((top, entry) => Math.max(top, entry.sequenceNumber), 0)
}

function parsedSummary(stdout: string): unknown {
  try {
    return JSON.parse(stdout)
  } catch {
    return stdout
  }
}

async function finalReport(summary: unknown, secrets: readonly string[]): Promise<string | null> {
  if (summary === null || typeof summary !== 'object' || !('report' in summary)) return null
  const path = (summary as { report: unknown }).report
  if (typeof path !== 'string') return null
  return redact(await readFile(path, 'utf8').catch(() => ''), secrets) || null
}

async function taskFor(fundMinutes: number): Promise<string> {
  if (fundMinutes === 20) return taskFile
  const text = await readFile(taskFile, 'utf8')
  const sentence = 'Give donors 20 minutes to fund it'
  if (!text.includes(sentence)) throw new Error(`${taskFile} no longer says “${sentence}”`)
  const path = join(stateDir, `task-fund-${fundMinutes}-minutes.md`)
  await mkdir(stateDir, { recursive: true, mode: 0o700 })
  await writeFile(path, text.replace(sentence, `Give donors ${fundMinutes} minutes to fund it`), {
    mode: 0o600,
  })
  return path
}

async function settledEmpty(grantId: string) {
  return waitFor(
    'the signer to end the unfunded grant',
    async () => {
      const view = await readGrantLedger(signerUrl, grantId)
      return view.state === 'open' || view.state === 'awaiting_request' ? undefined : view
    },
    10 * 60_000,
    10_000,
  )
    .then((view) => ({
      state: view.state,
      acceptedUsdc: formatUsdc(view.accepted),
      spentUsdc: formatUsdc(view.spent),
      payments: view.payments.length,
      empty: view.accepted === 0n && view.spent === 0n && view.payments.length === 0,
    }))
    .catch((error: unknown) => ({ error: String(error) }))
}

async function openEarlierRequests(env: Env, labAccount: string): Promise<string[]> {
  const feed = await readTopic({ topicId: need(env, 'REQUEST_FEED_TOPIC_ID'), fromSequence: 1 })
  const requests = feed.messages.flatMap((entry) =>
    entry.message.type === 'grant.request' && entry.payer === labAccount ? [entry.message] : [],
  )
  const open: string[] = []
  const unreadable: string[] = []
  for (const request of requests) {
    const view = await readGrantLedger(signerUrl, request.grantId).catch((error: unknown) => {
      unreadable.push(`${request.grantId} (${errorText(error)})`)
      return null
    })
    if (view && (view.state === 'open' || view.state === 'awaiting_request'))
      open.push(
        `${request.grantId} (open for funding until ${new Date(request.fundBy * 1000).toISOString()})`,
      )
  }
  if (unreadable.length > 0) {
    throw new Error(
      `refusing to start: the state of an earlier request from the lab cannot be read, so it may still be open for funding: ${unreadable.join(', ')}`,
    )
  }
  return open
}

const DONOR_ROUNDS = 2
const donorRounds: { code: number | null; seconds: number; finished: Finished }[] = []

async function retryBlocker(
  env: Env,
  grantId: string,
  donorAccount: string,
  requestSequence: number,
): Promise<string | null> {
  const view = await readGrantLedger(signerUrl, grantId)
  if (view.state !== 'open') return `the grant is ${view.state}`
  if (view.accepted > 0n) return 'the grant has accepted funding'
  const feed = await readTopic({
    topicId: need(env, 'REQUEST_FEED_TOPIC_ID'),
    fromSequence: requestSequence,
  })
  const rejected = feed.messages.find(
    (entry) =>
      entry.payer === donorAccount &&
      entry.message.type === 'treasury.decision' &&
      entry.message.verdict === 'rejected',
  )
  return rejected ? 'the donor’s policy rejected a swap in this run' : null
}

const { values } = parseArgs({
  options: {
    label: { type: 'string', default: 'full' },
    'max-calls': { type: 'string' },
    model: { type: 'string', default: 'sonnet' },
    turns: { type: 'string', default: '80' },
    timeout: { type: 'string', default: '2700' },
    'base-url': { type: 'string', default: defaultResultBaseUrl },
    donor: { type: 'string', default: 'cli' },
    pool: { type: 'string', default: 'check' },
    'fund-minutes': { type: 'string', default: '20' },
    'donor-turns': { type: 'string', default: '30' },
    'donor-timeout': { type: 'string', default: '900' },
    'donor-model': { type: 'string', default: 'sonnet' },
  },
})
const agentDonor = values.donor === 'agent'
if (!agentDonor && values.donor !== 'cli') throw new Error('--donor must be cli or agent')
if (values.pool !== 'check' && values.pool !== 'as-is')
  throw new Error('--pool must be check or as-is')
const fundMinutes = Number(values['fund-minutes'])
if (!Number.isInteger(fundMinutes) || fundMinutes < 2 || fundMinutes > 20)
  throw new Error('--fund-minutes must be a whole number from 2 to 20')
const mandate = JSON.parse(
  await readFile(mandateFile, 'utf8').catch(() => {
    throw new Error(`${mandateFile} is missing; run npm run fund-donor first`)
  }),
) as { maxPerGrantUsdc: string }
for (const url of [`${signerUrl}/healthz`, `${indexerUrl}/healthz`]) {
  const response = await fetch(url, { signal: AbortSignal.timeout(5_000) }).catch(() => null)
  if (!response?.ok) throw new Error(`${url} is not answering; start the stack in deploy/local`)
}
const env = await stackEnv()
const job = await loadJob(demoRoot)
const planned = plannedCalls(job)
const maxCalls = Number(values['max-calls'] ?? planned)
const lab = labEnv(env, {
  maxCalls,
  maxUsdc: mandate.maxPerGrantUsdc,
  maxTurns: Number(values.turns),
  timeoutSeconds: Number(values.timeout),
  resultBaseUrl: values['base-url'] ?? defaultResultBaseUrl,
  model: values.model ?? 'sonnet',
})
lab.AGENT_WAIT_MAX_SECONDS = String(Math.min(600, fundMinutes * 60 + 60))
const labTask = await taskFor(fundMinutes)
const accounts = {
  lab: need(env, 'LAB_ACCOUNT_ID'),
  donor: need(env, 'DONOR_ACCOUNT_ID'),
  operator: need(env, 'HEDERA_OPERATOR_ID'),
  provider: need(env, 'PROVIDER_ACCOUNT_ID'),
}

let poolBefore: PoolStatus | null = null
let poolRebalance: unknown = null
let donorReturn: { transactionId: string; usdc: string } | null = null
let donorAgent: Env | null = null
if (agentDonor) {
  const earlier = await openEarlierRequests(env, accounts.lab)
  if (earlier.length > 0) {
    throw new Error(
      `refusing to start: an earlier request from the lab is still open for funding, and the donor agent would see it beside the new one: ${earlier.join(', ')}`,
    )
  }
  const policy = await loadTreasuryPolicy(treasuryPolicyFile)
  poolBefore = await poolStatus()
  process.stdout.write(
    `pool: ${poolBefore.reserves.hbar} HBAR and ${poolBefore.reserves.usdc} USDC, ${poolBefore.poolMicroUsdcPerHbar} micro-USDC per HBAR against Hedera’s ${poolBefore.rate.microUsdcPerHbar}, ${poolBefore.deviationBps} bps apart\n`,
  )
  if (values.pool === 'check' && BigInt(poolBefore.deviationBps) > RUN_MAX_DEVIATION_BPS) {
    process.stdout.write(
      `the pool is more than ${RUN_MAX_DEVIATION_BPS} bps from Hedera’s rate; rebalancing it as the operator\n`,
    )
    try {
      poolRebalance = await rebalance(env, true)
    } catch (error) {
      throw new Error(
        `refusing to start: the pool is ${poolBefore.deviationBps} bps from Hedera’s rate and could not be rebalanced: ${error instanceof Error ? error.message : String(error)}`,
      )
    }
    poolBefore = await poolStatus()
    if (BigInt(poolBefore.deviationBps) > RUN_MAX_DEVIATION_BPS) {
      throw new Error(
        `refusing to start: after rebalancing the pool is still ${poolBefore.deviationBps} bps from Hedera’s rate`,
      )
    }
  } else if (values.pool === 'as-is') {
    process.stdout.write(
      'the pool is used as it is (--pool as-is); the donor’s policy is the only guard\n',
    )
  }
  const returned = await returnDonorUsdc(env)
  if (returned) {
    donorReturn = { transactionId: returned.transactionId, usdc: formatUsdc(returned.units) }
    process.stdout.write(
      `returned the donor’s ${donorReturn.usdc} USDC to the operator: ${returned.transactionId}\n`,
    )
  }
  const budget = await demoBudget()
  let forBudget: bigint | null = null
  try {
    forBudget = await quoteHbarIn(budget)
  } catch (error) {
    if (values.pool === 'check') {
      throw new Error(
        `refusing to start: the router could not quote the HBAR for ${formatUsdc(budget)} USDC: ${errorText(error)}`,
      )
    }
  }
  const maxHbar = sessionHbarCeiling(forBudget, policy.maxSwap)
  const held = await accountHoldings(accounts.donor)
  const needed = policy.minReserve + (forBudget ?? 0n) + 200_000_000n
  if (values.pool === 'check' && held.tinybar < needed) {
    throw new Error(
      `refusing to start: the donor holds ${formatHbar(held.tinybar)} HBAR; the swap (${formatHbar(forBudget ?? 0n)}), the first-gift fee and messages (about 2) and the policy’s reserve (${formatHbar(policy.minReserve)}) need ${formatHbar(needed)}. Top it up with npm run fund-donor -- --hbar <n>`,
    )
  }
  donorAgent = donorAgentEnv(env, {
    budget,
    maxHbar,
    maxTurns: Number(values['donor-turns']),
    timeoutSeconds: Number(values['donor-timeout']),
    model: values['donor-model'] ?? 'sonnet',
  })
}
const donor = donorEnv(env)
const secrets = secretsOf({ ...env, ...lab, ...donor, ...(donorAgent ?? {}) })
const before = await balances(accounts)
const after = await lastSequence(env)
const server = await reportServer()
const startedAt = Date.now()
process.stdout.write(
  `lab run (${values.label}): session ceiling ${maxCalls} calls, ${lab.AGENT_SESSION_MAX_USDC} USDC, ${lab.AGENT_MAX_TURNS} turns, ${fundMinutes} minutes to fund\n`,
)
if (donorAgent) {
  process.stdout.write(
    `donor agent: session ceiling ${donorAgent.AGENT_SESSION_MAX_HBAR} HBAR, ${donorAgent.AGENT_SESSION_MAX_USDC} USDC, ${donorAgent.AGENT_SESSION_MAX_CALLS} money-moving calls, ${donorAgent.AGENT_MAX_TURNS} turns; policy ${treasuryPolicyFile}\n`,
  )
}
const labRun = started(
  [runLabScript, '--task', labTask],
  { ...process.env, ...lab } as Env,
  secrets,
  'lab',
)
let failure: string | null = null
function failed(error: unknown): void {
  const text = redact(errorText(error), secrets)
  failure ??= text
  process.stdout.write(`the run failed after the lab started: ${text}; stopping the lab\n`)
  if (labRun.child.exitCode !== null || labRun.child.signalCode !== null) return
  labRun.child.kill('SIGTERM')
  setTimeout(() => labRun.child.kill('SIGKILL'), 30_000).unref()
}
type Funded = {
  grantId: string
  budget: bigint
  sequence: number
  funded: Finished
  donorStarted: number
  donorSeconds: number
}
const funding: Promise<Funded | { error: string }> = (async (): Promise<Funded> => {
  const request = await waitFor(
    'the lab’s grant.request on the feed',
    () => newRequest(env, accounts.lab, job.settings.title, after),
    20 * 60_000,
  )
  const donorStarted = Date.now()
  if (donorAgent) {
    process.stdout.write(
      `request for ${request.grantId}, budget ${formatUsdc(request.budget)} USDC; starting the donor agent\n`,
    )
    for (;;) {
      const roundStarted = Date.now()
      const round = await run(
        [runDonorScript],
        { ...process.env, ...donorAgent } as Env,
        secrets,
        'donor',
      )
      const roundSeconds = Math.round((Date.now() - roundStarted) / 1000)
      donorRounds.push({ code: round.code, seconds: roundSeconds, finished: round })
      process.stdout.write(
        `donor run exited ${round.code} after ${roundSeconds} s\n${round.stdout}\n`,
      )
      if (round.code === 0 || donorRounds.length >= DONOR_ROUNDS) break
      const reason = await retryBlocker(env, request.grantId, accounts.donor, request.sequence)
      if (reason) {
        process.stdout.write(`not starting another donor round: ${reason}\n`)
        break
      }
      process.stdout.write(
        'the grant is still open and unfunded and no policy rejected a swap; starting one more donor round\n',
      )
      await sleep(15_000)
    }
    const last = donorRounds.at(-1)
    if (!last) throw new Error('no donor round ran')
    const funded = last.finished
    const donorSeconds = Math.round((Date.now() - donorStarted) / 1000)
    return { ...request, funded, donorStarted, donorSeconds }
  }
  process.stdout.write(
    `request for ${request.grantId}, budget ${formatUsdc(request.budget)} USDC; funding it as the donor\n`,
  )
  const funded = await run(
    [toolsBin, 'fund-grant', '--grant', request.grantId, '--amount', formatUsdc(request.budget)],
    donor,
    secrets,
    'donor',
  )
  process.stdout.write(funded.stdout)
  return {
    ...request,
    funded,
    donorStarted,
    donorSeconds: Math.round((Date.now() - donorStarted) / 1000),
  }
})().catch((error: unknown) => {
  failed(error)
  return { error: String(error) }
})
const finished = await labRun.finished.catch((error: unknown): Finished => {
  failed(error)
  return { code: null, stdout: '', stderr: String(error) }
})
const request = await funding
const seconds = Math.round((Date.now() - startedAt) / 1000)
const labSummary = parsedSummary(finished.stdout)
process.stdout.write(`lab run exited ${finished.code} after ${seconds} s\n${finished.stdout}\n`)
const grantId = 'grantId' in request ? request.grantId : null
const nothingPosted = finished.code === 4
let verification: Awaited<ReturnType<typeof verifyGrant>> | null = null
let donorVerification: Awaited<ReturnType<typeof verifyDonorAgent>> | null = null
let unfunded: unknown = null
let verificationError: string | null = null
const donorUsdcBefore = BigInt(before.donor?.usdcUnits ?? 0)
try {
  if (grantId && agentDonor && nothingPosted) {
    unfunded = await settledEmpty(grantId)
  } else if (grantId) {
    verification = await verifyGrant(env, grantId, { full: maxCalls >= planned, waitClose: true })
    if (agentDonor && 'funded' in request) {
      donorVerification = await verifyDonorAgent(env, grantId, {
        donorUsdcBefore,
        requestSequence: request.sequence,
        labExit: finished.code,
        donorExit: request.funded.code,
      })
    }
  }
} catch (error) {
  verificationError = error instanceof Error ? error.message : String(error)
  process.stdout.write(`verification failed: ${redact(verificationError, secrets)}\n`)
} finally {
  server.close()
}
const timeline =
  grantId && 'sequence' in request
    ? await buildTimeline(env, {
        grantId,
        donorAccount: accounts.donor,
        requestSequence: request.sequence,
      }).catch((error: unknown) => ({ error: String(error) }))
    : null
if (verification && Array.isArray(timeline)) {
  const check = timelineCheck(timeline)
  verification.checks.push(check)
  verification.passed = verification.passed && check.ok
}
const afterBalances = await balances(accounts).catch((error: unknown) => ({
  error: error instanceof Error ? error.message : String(error),
}))
const donorSummary = 'funded' in request && agentDonor ? parsedSummary(request.funded.stdout) : null
const evidence = {
  label: values.label,
  donorMode: agentDonor ? 'agent' : 'cli',
  startedAt: new Date(startedAt).toISOString(),
  seconds,
  fundMinutes,
  labExitCode: finished.code,
  labSummary,
  labReport: await finalReport(labSummary, secrets),
  donorExitCode: 'funded' in request ? request.funded.code : null,
  donorSeconds: 'funded' in request ? request.donorSeconds : null,
  donorSummary,
  donorReport: await finalReport(donorSummary, secrets),
  donorRounds: await Promise.all(
    donorRounds.map(async (round) => {
      const summary = parsedSummary(round.finished.stdout)
      return {
        exitCode: round.code,
        seconds: round.seconds,
        summary,
        report: await finalReport(summary, secrets),
      }
    }),
  ),
  donorUsdcBefore: donorUsdcBefore.toString(),
  donorReturn,
  treasuryPolicy: agentDonor
    ? await readFile(treasuryPolicyFile, 'utf8')
        .then((text): unknown => JSON.parse(text))
        .catch((error: unknown) => ({ error: errorText(error) }))
    : null,
  donorSession: donorAgent
    ? {
        maxHbar: donorAgent.AGENT_SESSION_MAX_HBAR,
        maxUsdc: donorAgent.AGENT_SESSION_MAX_USDC,
        maxCalls: donorAgent.AGENT_SESSION_MAX_CALLS,
      }
    : null,
  pool: agentDonor
    ? {
        mode: values.pool,
        before: poolBefore,
        rebalance: poolRebalance,
        after: await poolStatus().catch((error: unknown) => ({ error: String(error) })),
      }
    : null,
  request:
    'grantId' in request
      ? {
          grantId: request.grantId,
          budgetUsdc: formatUsdc(request.budget),
          sequence: request.sequence,
          fundOutput: agentDonor ? null : request.funded.stdout,
          fundExit: request.funded.code,
        }
      : request,
  verification,
  donorVerification,
  unfunded,
  verificationError,
  failure,
  timeline,
  balances: { before, after: afterBalances },
}
await mkdir(runsDir, { recursive: true, mode: 0o700 })
const path = join(
  runsDir,
  `${values.label}-${new Date(startedAt).toISOString().replace(/[:.]/g, '-')}.json`,
)
await writeFile(path, `${redact(JSON.stringify(evidence, null, 2), secrets)}\n`, { mode: 0o600 })
process.stdout.write(
  `${redact(JSON.stringify({ verification, donorVerification, unfunded, timeline }, null, 2), secrets)}\nevidence ${path}\n`,
)
const donorOk = !agentDonor || ('funded' in request && request.funded.code === 0)
process.exitCode =
  failure === null &&
  finished.code === 0 &&
  donorOk &&
  verificationError === null &&
  verification?.passed &&
  (donorVerification === null || donorVerification.passed)
    ? 0
    : 1
