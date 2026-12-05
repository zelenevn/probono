import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { readTopic } from '@probono/shared'
import { answerOf, fieldOf } from './cli-output.ts'
import { parseEnvFile } from './env-file.ts'
import {
  balancesOf,
  sameTransaction,
  successfulTransaction,
  usdcCredit,
  waitFor,
} from './mirror.ts'
import {
  BUDGET_UNITS,
  GRANT_CALLS,
  gatewayEndpoint,
  PER_CALL_CAP_USDC,
  PORTS,
  UNIT_PRICE_UNITS,
} from './plan.ts'
import { repoRoot, stackPaths } from './state.ts'
import { Blocked, type Evidence, runSteps, type Step, type StepReport } from './steps.ts'
import { formatHbar, formatUsdc, parseUsdcText } from './usdc.ts'

const paths = stackPaths()
const toolsBin = join(repoRoot, 'agents', 'tools', 'src', 'bin.ts')
const signerUrl = `http://127.0.0.1:${PORTS.signer}`
const indexerUrl = `http://127.0.0.1:${PORTS.indexer}`
const endpoint = gatewayEndpoint()
const say = (line: string) => process.stdout.write(`${line}\n`)

type Role = 'lab' | 'donor'
type Env = Record<string, string>

function need(env: Env, name: string): string {
  const value = env[name]
  if (!value) throw new Error(`${name} is missing from deploy/local/.env; run ./setup.sh`)
  return value
}

function cliEnv(env: Env, role: Role): NodeJS.ProcessEnv {
  const base = {
    PATH: process.env.PATH ?? '',
    HOME: process.env.HOME ?? '',
    HEDERA_NETWORK: 'testnet',
    POLICY_SIGNER_URL: signerUrl,
    PROBONO_POLICY_KEY: need(env, 'PROBONO_POLICY_KEY'),
    PROBONO_NAME_SOURCE: 'file',
    PROBONO_NAME_DIRECTORY: paths.namesFile,
    REQUEST_FEED_TOPIC_ID: need(env, 'REQUEST_FEED_TOPIC_ID'),
    RECEIPT_LOG_TOPIC_ID: need(env, 'RECEIPT_LOG_TOPIC_ID'),
    PROBONO_RECORDS_DIR: join(paths.recordsDir, role),
  }
  if (role === 'lab') {
    return {
      ...base,
      AGENT_ACCOUNT_ID: need(env, 'LAB_ACCOUNT_ID'),
      AGENT_ACCOUNT_KEY: need(env, 'LAB_ACCOUNT_KEY'),
      AGENT_ENS_NAME: need(env, 'LAB_NAME'),
      POLICY_SIGNER_TOKEN: need(env, 'POLICY_SIGNER_TOKEN'),
      PROBONO_GRANT_KEYS_DIR: paths.grantKeysDir,
    }
  }
  return {
    ...base,
    AGENT_ACCOUNT_ID: need(env, 'DONOR_ACCOUNT_ID'),
    AGENT_ACCOUNT_KEY: need(env, 'DONOR_ACCOUNT_KEY'),
    AGENT_ENS_NAME: need(env, 'DONOR_NAME'),
    PROBONO_DONOR_MANDATE: paths.mandateFile,
    PROBONO_DONATIONS_PATH: paths.donationsFile,
  }
}

function probono(env: Env, role: Role, args: string[]): Promise<string> {
  say(
    `  $ probono ${args.map((arg) => (/\s/.test(arg) ? JSON.stringify(arg) : arg)).join(' ')}   (as ${role})`,
  )
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [toolsBin, ...args], {
      cwd: repoRoot,
      env: cliEnv(env, role),
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString()
    })
    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString()
    })
    const timer = setTimeout(() => child.kill('SIGTERM'), 5 * 60_000)
    child.on('error', reject)
    child.on('close', (code) => {
      clearTimeout(timer)
      for (const line of `${stdout}${stderr}`.trimEnd().split('\n')) say(`    ${line}`)
      if (code === 0) resolve(stdout)
      else reject(new Error(`probono ${args[0]} exited ${code}: ${stderr.trim() || stdout.trim()}`))
    })
  })
}

async function getJson<T>(url: string): Promise<T> {
  const response = await fetch(url, { signal: AbortSignal.timeout(10_000) })
  if (!response.ok) throw new Error(`${url} answered ${response.status}`)
  return (await response.json()) as T
}

type Credit = { account: string; amount: string }
type GrantView = {
  state: string
  spent: string
  balance: string
  reserved: string
  returns: { transactionId: string; kind: string | null; credits: Credit[] }[]
  closing: { status: string }
}

function grantView(grantId: string): Promise<GrantView> {
  return getJson<GrantView>(`${signerUrl}/grants/${grantId}`)
}

async function healthy(): Promise<void> {
  for (const url of [
    `${signerUrl}/healthz`,
    `${endpoint.replace('/v1/chat/completions', '')}/healthz`,
    `${indexerUrl}/healthz`,
  ]) {
    const response = await fetch(url, { signal: AbortSignal.timeout(5_000) }).catch(() => undefined)
    if (!response?.ok)
      throw new Error(
        `${url} is not answering; start the stack with docker compose up -d --build --wait`,
      )
  }
}

function checkAnswer(answer: string): string {
  if (answer.trim().length === 0) throw new Error('the model answered with empty text')
  return answer
}

async function receiptFor(env: Env, transactionId: string) {
  const provider = need(env, 'PROVIDER_ACCOUNT_ID')
  return waitFor(
    `the gateway's usage.receipt for ${transactionId}`,
    async () => {
      const read = await readTopic({ topicId: need(env, 'RECEIPT_LOG_TOPIC_ID'), fromSequence: 1 })
      return read.messages.find(
        (entry) =>
          entry.message.type === 'usage.receipt' &&
          sameTransaction(entry.message.txId, transactionId) &&
          entry.payer === provider,
      )
    },
    { timeoutMs: 180_000, pollMs: 5_000 },
  )
}

async function receiptStep(env: Env, transactionId: string, evidence: Evidence): Promise<Evidence> {
  const receipt = await receiptFor(env, transactionId)
  evidence.receiptSequence = receipt.sequenceNumber
  evidence.receiptConsensus = receipt.consensusTimestamp
  evidence.receipt = receipt.message
  const checked = await probono(env, 'lab', ['check-receipt', '--transaction', transactionId])
  const status = fieldOf(checked, 'receipt')
  evidence.checkReceipt = status
  if (!status.startsWith('matched')) throw new Error(`check-receipt reports ${status}`)
  return evidence
}

async function paidByLab(env: Env, prompt: string, seed: string, evidence: Evidence) {
  const output = await probono(env, 'lab', [
    'call',
    '--provider',
    endpoint,
    '--prompt',
    prompt,
    '--model',
    need(env, 'LOCAL_MODEL'),
    '--template',
    'chatml',
    '--seed',
    seed,
    '--max-usdc',
    PER_CALL_CAP_USDC,
  ])
  const answer = checkAnswer(answerOf(output, 'paid'))
  const transactionId = fieldOf(output, 'transaction')
  evidence.transaction = transactionId
  const mirror = await successfulTransaction(transactionId)
  const credit = usdcCredit(mirror, need(env, 'PROVIDER_ACCOUNT_ID'))
  if (credit !== UNIT_PRICE_UNITS)
    throw new Error(`the provider received ${credit} units, not ${UNIT_PRICE_UNITS}`)
  return { answer, transactionId }
}

function steps(env: Env, shared: Evidence): Step[] {
  const model = need(env, 'LOCAL_MODEL')
  const provider = need(env, 'PROVIDER_ACCOUNT_ID')
  const operator = need(env, 'HEDERA_OPERATOR_ID')
  const donor = need(env, 'DONOR_ACCOUNT_ID')
  return [
    {
      number: 1,
      title: 'Quote the gateway and make one plain paid call from the lab',
      run: async (evidence) => {
        const quote = await probono(env, 'lab', [
          'quote',
          '--provider',
          endpoint,
          '--prompt',
          'Name one prime number and say why it is prime.',
          '--model',
          model,
          '--template',
          'chatml',
        ])
        const quoted = parseUsdcText(fieldOf(quote, 'amount').split(' ')[0] ?? '')
        evidence.quote = `${formatUsdc(quoted)} USDC to ${fieldOf(quote, 'pay to')}`
        if (quoted !== UNIT_PRICE_UNITS)
          throw new Error(`the gateway quoted ${quoted} units, not ${UNIT_PRICE_UNITS}`)
        const { answer, transactionId } = await paidByLab(
          env,
          'Name one prime number and say why it is prime.',
          '0',
          evidence,
        )
        shared.plainCall = transactionId
        return { answer: answer.slice(0, 400) }
      },
    },
    {
      number: 2,
      title: "The gateway's receipt for that call is on the receipt topic and matches",
      run: (evidence) => receiptStep(env, String(shared.plainCall), evidence),
    },
    {
      number: 3,
      title: 'Open a grant through the signer and publish its request for two calls',
      run: async (evidence) => {
        const opened = await probono(env, 'lab', ['open-grant'])
        const grantId = fieldOf(opened, 'grant')
        shared.grantId = grantId
        shared.grantAccount = fieldOf(opened, 'account')
        evidence.grantId = grantId
        evidence.grantAccount = shared.grantAccount
        evidence.openTransaction = fieldOf(opened, 'transaction')
        await successfulTransaction(String(evidence.openTransaction))
        const now = Math.floor(Date.now() / 1000)
        const specHash = createHash('sha256')
          .update('probono local stack: one grant end to end')
          .digest('hex')
        const posted = await probono(env, 'lab', [
          'post-request',
          '--grant',
          grantId,
          '--title',
          'Local stack end-to-end grant',
          '--spec-uri',
          'https://example.org/probono-local/spec.md',
          '--spec-hash',
          specHash,
          '--fund-by',
          String(now + 1800),
          '--spend-by',
          String(now + 3600),
          '--line',
          `${need(env, 'PROVIDER_NAME')},${model},${GRANT_CALLS}`,
        ])
        const budget = parseUsdcText(fieldOf(posted, 'budget').split(' ')[0] ?? '')
        evidence.budget = `${formatUsdc(budget)} USDC`
        evidence.requestSequence = fieldOf(posted, 'sequence')
        evidence.requestTransaction = fieldOf(posted, 'transaction')
        await successfulTransaction(String(evidence.requestTransaction))
        if (budget !== BUDGET_UNITS)
          throw new Error(`the request's budget is ${budget} units, not ${BUDGET_UNITS}`)
        return evidence
      },
    },
    {
      number: 4,
      title:
        'The donor lists, verifies and funds the request with the exact budget; the grant is active',
      run: async (evidence) => {
        const grantId = String(shared.grantId)
        const listed = await probono(env, 'donor', ['list-requests'])
        if (!listed.includes(grantId)) throw new Error(`list-requests does not show ${grantId}`)
        const verified = await probono(env, 'donor', ['verify-request', '--grant', grantId])
        if (/ FAIL /.test(verified)) throw new Error('verify-request failed a check')
        const funded = await probono(env, 'donor', [
          'fund-grant',
          '--grant',
          grantId,
          '--amount',
          formatUsdc(BUDGET_UNITS),
        ])
        const transactionId = fieldOf(funded, 'transfer')
        evidence.fundTransaction = transactionId
        evidence.fundingMessage = fieldOf(funded, 'funding')
        const mirror = await successfulTransaction(transactionId)
        const credit = usdcCredit(mirror, String(shared.grantAccount))
        if (credit !== BUDGET_UNITS)
          throw new Error(`the grant account received ${credit} units, not ${BUDGET_UNITS}`)
        const view = await waitFor(
          'the signer to show the grant as active',
          async () => {
            const current = await grantView(grantId)
            return current.state === 'active' ? current : undefined
          },
          { timeoutMs: 90_000 },
        )
        evidence.signerState = view.state
        return evidence
      },
    },
    {
      number: 5,
      title:
        'One grant-funded call through the signer and the gateway; the signer shows it as spent',
      run: async (evidence) => {
        const grantId = String(shared.grantId)
        const output = await probono(env, 'lab', [
          'grant-call',
          '--grant',
          grantId,
          '--provider-name',
          need(env, 'PROVIDER_NAME'),
          '--prompt',
          'In one sentence, what is a research grant?',
          '--model',
          model,
          '--template',
          'chatml',
          '--max-usdc',
          PER_CALL_CAP_USDC,
        ])
        const answer = checkAnswer(answerOf(output, 'grant'))
        const transactionId = fieldOf(output, 'transaction')
        shared.grantCall = transactionId
        shared.grantAnswer = answer
        evidence.transaction = transactionId
        evidence.answer = answer.slice(0, 400)
        const mirror = await successfulTransaction(transactionId)
        if (usdcCredit(mirror, provider) !== UNIT_PRICE_UNITS)
          throw new Error('the provider was not paid the unit price')
        if (usdcCredit(mirror, String(shared.grantAccount)) !== -UNIT_PRICE_UNITS)
          throw new Error('the payment did not come from the grant account')
        const view = await waitFor(
          'the signer to count the payment as spent',
          async () => {
            const current = await grantView(grantId)
            return current.spent === UNIT_PRICE_UNITS.toString() && current.reserved === '0'
              ? current
              : undefined
          },
          { timeoutMs: 90_000 },
        )
        evidence.signerSpent = `${formatUsdc(BigInt(view.spent))} USDC`
        return evidence
      },
    },
    {
      number: 6,
      title: 'The receipt for the grant-funded call is on the receipt topic and matches',
      run: (evidence) => receiptStep(env, String(shared.grantCall), evidence),
    },
    {
      number: 7,
      title:
        'Post the result; the signer refunds the unspent half, posts grant.closed and shows the grant closed at zero',
      run: async (evidence) => {
        const grantId = String(shared.grantId)
        const resultHash = createHash('sha256').update(String(shared.grantAnswer)).digest('hex')
        const posted = await probono(env, 'lab', [
          'post-result',
          '--grant',
          grantId,
          '--result-uri',
          'https://example.org/probono-local/result.json',
          '--result-hash',
          resultHash,
        ])
        evidence.resultTransaction = fieldOf(posted, 'transaction')
        await successfulTransaction(String(evidence.resultTransaction))
        say(
          '  waiting for the closing job (first run 136 s after the signer started, then every 30 s)',
        )
        const view = await waitFor(
          'the signer to show the grant closed with a zero balance',
          async () => {
            const current = await grantView(grantId)
            return current.state === 'closed' && current.balance === '0' ? current : undefined
          },
          { timeoutMs: 10 * 60_000, pollMs: 10_000 },
        )
        const refund = view.returns.find((entry) => entry.kind === 'unspent')
        const expected = (BUDGET_UNITS - UNIT_PRICE_UNITS).toString()
        const credit = refund?.credits.find((entry) => entry.account === donor)
        if (!refund || credit?.amount !== expected) {
          throw new Error(
            `no unspent return of ${expected} units to the donor ${donor}: ${JSON.stringify(view.returns)}`,
          )
        }
        evidence.refundTransaction = refund.transactionId
        const mirror = await successfulTransaction(refund.transactionId)
        if (usdcCredit(mirror, donor) !== BigInt(expected))
          throw new Error('the ledger does not show the refund to the donor')
        const closed = await waitFor(
          'grant.closed from the operator on the request topic',
          async () => {
            const read = await readTopic({
              topicId: need(env, 'REQUEST_FEED_TOPIC_ID'),
              fromSequence: 1,
            })
            return read.messages.find(
              (entry) =>
                entry.message.type === 'grant.closed' &&
                entry.message.grantId === grantId &&
                entry.payer === operator,
            )
          },
          { timeoutMs: 60_000 },
        )
        evidence.closedSequence = closed.sequenceNumber
        evidence.closedMessage = closed.message
        evidence.signer = {
          state: view.state,
          balance: view.balance,
          spent: view.spent,
          closing: view.closing.status,
        }
        return evidence
      },
    },
    {
      number: 8,
      title: "The indexer's API shows both payments with their receipts matched",
      run: async (evidence) => {
        type Payment = { txId: string; status: string; consensusTimestamp: string }
        type Page = { payments: Payment[]; indexedAt: string | null; receiptTopic: string }
        const find = (page: Page, id: string) =>
          page.payments.find((entry) => sameTransaction(entry.txId, id))
        const plain = String(shared.plainCall)
        const grant = String(shared.grantCall)
        const grantMirror = await successfulTransaction(grant)
        const page = await waitFor(
          'the indexer to match the plain payment and read past the grant payment',
          async () => {
            const current = await getJson<Page>(`${indexerUrl}/payments?limit=100`)
            const indexedAt = current.indexedAt ? Date.parse(current.indexedAt) / 1000 : 0
            const readPastGrant = indexedAt > Number(grantMirror.consensus_timestamp)
            return find(current, plain)?.status === 'matched' &&
              (find(current, grant)?.status === 'matched' || readPastGrant)
              ? current
              : undefined
          },
          { timeoutMs: 8 * 60_000, pollMs: 15_000 },
        )
        evidence.receiptTopic = page.receiptTopic
        evidence.indexedAt = page.indexedAt
        evidence.plainPayment = find(page, plain)
        const grantPayment = find(page, grant)
        evidence.grantPayment = grantPayment ?? null
        if (grantPayment?.status === 'matched') return evidence
        throw new Blocked(
          `the indexer lists the plain payment as matched but not the grant payment ${grant}: it reads only INDEXER_ESCROW_ACCOUNT (${need(env, 'LAB_ACCOUNT_ID')}, the lab's own account), and the grant paid from its own account ${String(shared.grantAccount)}`,
          evidence,
        )
      },
    },
  ]
}

async function determinism(env: Env) {
  const prompt = 'Write one short sentence about the colour of the sky.'
  const first = await paidByLab(env, prompt, '42', {})
  const second = await paidByLab(env, prompt, '42', {})
  return {
    seed: 42,
    identical: first.answer === second.answer,
    transactions: [first.transactionId, second.transactionId],
    answers: [first.answer, second.answer],
  }
}

async function main(): Promise<void> {
  const env = parseEnvFile(await readFile(paths.envFile, 'utf8'))
  await healthy()
  const accounts = [
    'HEDERA_OPERATOR_ID',
    'LAB_ACCOUNT_ID',
    'DONOR_ACCOUNT_ID',
    'PROVIDER_ACCOUNT_ID',
  ].map((name) => need(env, name))
  const before = await Promise.all(accounts.map((account) => balancesOf(account)))
  const started = Date.now()
  const shared: Evidence = {}
  const reports = await runSteps(steps(env, shared), (report: StepReport) => {
    say(
      `step ${report.number} ${report.status.toUpperCase()} (${report.seconds} s): ${report.title}${report.detail ? `\n  ${report.detail}` : ''}`,
    )
  })
  let sameSeed: unknown = null
  if (reports[0]?.status === 'passed') {
    say('same request, same seed, twice:')
    sameSeed = await determinism(env).catch((error: unknown) => ({
      error: error instanceof Error ? error.message : String(error),
    }))
    say(`  ${JSON.stringify(sameSeed)}`)
  }
  await new Promise((done) => setTimeout(done, 8_000))
  const after = await Promise.all(accounts.map((account) => balancesOf(account)))
  const hbarSpent = before.reduce(
    (sum, entry, index) => sum + entry.hbar - (after[index]?.hbar ?? 0n),
    0n,
  )
  const providerEarned = (after[3]?.usdc ?? 0n) - (before[3]?.usdc ?? 0n)
  const seconds = Math.round((Date.now() - started) / 1000)
  const summary = {
    finishedAt: new Date().toISOString(),
    seconds,
    steps: reports,
    sameSeed,
    cost: {
      hbarFees: formatHbar(hbarSpent),
      usdcPaidToProvider: formatUsdc(providerEarned),
      note: 'HBAR is the fees paid by the operator, lab, donor and provider together; the USDC went to the throwaway provider and comes back at teardown',
    },
  }
  await mkdir(paths.runsDir, { recursive: true })
  const file = join(paths.runsDir, `run-${summary.finishedAt.replace(/[:.]/g, '-')}.json`)
  await writeFile(
    file,
    `${JSON.stringify(summary, (_key, value) => (typeof value === 'bigint' ? value.toString() : value), 2)}\n`,
  )
  say('')
  for (const report of reports)
    say(`step ${report.number}  ${report.status.padEnd(8)} ${report.title}`)
  say(
    `took ${seconds} s; fees ${summary.cost.hbarFees} HBAR; ${summary.cost.usdcPaidToProvider} USDC paid to the provider`,
  )
  say(`evidence ${file}`)
  if (reports.some((report) => report.status === 'failed')) process.exitCode = 1
}

main().catch((error: unknown) => {
  process.stderr.write(
    `run-grant failed: ${error instanceof Error ? error.message : String(error)}\n`,
  )
  process.exitCode = 1
})
