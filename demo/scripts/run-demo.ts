import { spawn } from 'node:child_process'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { parseArgs } from 'node:util'
import { config, readTopic } from '@probono/shared'
import { formatUsdc, loadJob, plannedCalls } from '@probono/tools'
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
  stackEnv,
  taskFile,
  toolsBin,
  waitFor,
} from './stack.ts'
import { verifyGrant } from './verify.ts'

type Finished = { code: number | null; stdout: string; stderr: string }

function run(
  args: string[],
  env: Env,
  secrets: readonly string[],
  echo: string,
): Promise<Finished> {
  return new Promise((done, fail) => {
    const child = spawn(process.execPath, args, {
      cwd: repoRoot,
      env: { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '', ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString()
    })
    child.stderr.on('data', (chunk: Buffer) => {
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

const { values } = parseArgs({
  options: {
    label: { type: 'string', default: 'full' },
    'max-calls': { type: 'string' },
    model: { type: 'string', default: 'sonnet' },
    turns: { type: 'string', default: '80' },
    timeout: { type: 'string', default: '2700' },
    'base-url': { type: 'string', default: defaultResultBaseUrl },
  },
})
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
const donor = donorEnv(env)
const secrets = secretsOf({ ...env, ...lab, ...donor })
const accounts = {
  lab: need(env, 'LAB_ACCOUNT_ID'),
  donor: need(env, 'DONOR_ACCOUNT_ID'),
  operator: need(env, 'HEDERA_OPERATOR_ID'),
  provider: need(env, 'PROVIDER_ACCOUNT_ID'),
}
const before = await balances(accounts)
const after = await lastSequence(env)
const server = await reportServer()
const started = Date.now()
process.stdout.write(
  `lab run (${values.label}): session ceiling ${maxCalls} calls, ${lab.AGENT_SESSION_MAX_USDC} USDC, ${lab.AGENT_MAX_TURNS} turns\n`,
)
const labRun = run(
  [runLabScript, '--task', taskFile],
  { ...process.env, ...lab } as Env,
  secrets,
  'lab',
)
const funding = (async () => {
  const request = await waitFor(
    'the lab’s grant.request on the feed',
    () => newRequest(env, accounts.lab, job.settings.title, after),
    20 * 60_000,
  )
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
  return { ...request, funded }
})()
const finished = await labRun
const request = await funding.catch((error: unknown) => ({ error: String(error) }))
const seconds = Math.round((Date.now() - started) / 1000)
let labSummary: unknown = null
try {
  labSummary = JSON.parse(finished.stdout)
} catch {
  labSummary = finished.stdout
}
process.stdout.write(`lab run exited ${finished.code} after ${seconds} s\n${finished.stdout}\n`)
const grantId = 'grantId' in request ? request.grantId : null
let verification: Awaited<ReturnType<typeof verifyGrant>> | null = null
let verificationError: string | null = null
try {
  verification = grantId
    ? await verifyGrant(env, grantId, { full: maxCalls >= planned, waitClose: true })
    : null
} catch (error) {
  verificationError = error instanceof Error ? error.message : String(error)
  process.stdout.write(`verification failed: ${redact(verificationError, secrets)}\n`)
} finally {
  server.close()
}
const afterBalances = await balances(accounts).catch((error: unknown) => ({
  error: error instanceof Error ? error.message : String(error),
}))
const evidence = {
  label: values.label,
  startedAt: new Date(started).toISOString(),
  seconds,
  labExitCode: finished.code,
  labSummary,
  request:
    'grantId' in request
      ? {
          grantId: request.grantId,
          budgetUsdc: formatUsdc(request.budget),
          sequence: request.sequence,
          fundOutput: request.funded.stdout,
          fundExit: request.funded.code,
        }
      : request,
  verification,
  verificationError,
  balances: { before, after: afterBalances },
}
await mkdir(runsDir, { recursive: true, mode: 0o700 })
const path = join(
  runsDir,
  `${values.label}-${new Date(started).toISOString().replace(/[:.]/g, '-')}.json`,
)
await writeFile(path, `${redact(JSON.stringify(evidence, null, 2), secrets)}\n`, { mode: 0o600 })
process.stdout.write(`${JSON.stringify(verification, null, 2)}\nevidence ${path}\n`)
process.exitCode = finished.code === 0 && verificationError === null && verification?.passed ? 0 : 1
