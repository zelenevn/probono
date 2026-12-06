import { spawn } from 'node:child_process'
import { readFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { clockOf, type Sleep } from './clock.ts'
import { ToolsError } from './errors.ts'
import { benchmarkModel } from './node-capacity.ts'
import { servingMarketOf } from './provider-market.ts'
import { providerPolicyHash } from './provider-policy.ts'
import {
  checkGateway,
  type GatewayCheck,
  type ProviderDeps,
  readDecision,
  readLatest,
  type SavedDecision,
} from './provider-serving.ts'
import {
  type FileModes,
  readServing,
  writeJsonAtomic,
  writeServing,
  writeTextAtomic,
} from './provider-store.ts'
import { decideServing, type ServingDecision, type TierPrice } from './serving-decision.ts'
import { formatUsdc } from './usdc.ts'

export const NODE_DIR_ENV = 'PROBONO_PROVIDER_NODE_DIR'
export const COMPOSE_TIMEOUT_MS = 600_000
const CHECK_TRIES = 5
const CHECK_WAIT_MS = 2_000
const OUTPUT_SHOWN = 300
const sharedModes: FileModes = { dir: 0o755, file: 0o644 }

export type ComposeResult = { code: number; output: string }

export type ComposeRunner = {
  up(): Promise<ComposeResult>
  stop(): Promise<ComposeResult>
}

export type ApplyDeps = ProviderDeps & {
  nodeDir: string
  account: string
  providerName?: string
  compose: ComposeRunner
  sleep?: Sleep
  checkTries?: number
}

export type AppliedServing = {
  decisionId: string
  model: string
  previousModel: string | null
  changed: boolean
  prices: TierPrice[]
  maxInFlight: number
  measuredTokensPerSecond: number
  pricesPath: string
  gateway: GatewayCheck
  ownerTodo: string[]
}

export const stateDirOf = (nodeDir: string): string => join(nodeDir, 'state')
export const pricesPathOf = (nodeDir: string): string => join(stateDirOf(nodeDir), 'prices.json')
export const gatewayEnvPathOf = (nodeDir: string): string =>
  join(stateDirOf(nodeDir), 'gateway.env')
const previousPricesPathOf = (nodeDir: string) => join(stateDirOf(nodeDir), 'prices.previous.json')
const previousGatewayEnvPathOf = (nodeDir: string) =>
  join(stateDirOf(nodeDir), 'gateway.previous.env')

function runCompose(nodeDir: string, args: string[], timeoutMs: number): Promise<ComposeResult> {
  return new Promise((resolve) => {
    let output = ''
    const keep = (chunk: Buffer | string) => {
      output = `${output}${chunk.toString()}`.slice(-4_000)
    }
    const child = spawn('docker', ['compose', ...args], {
      cwd: nodeDir,
      shell: false,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    child.stdout.on('data', keep)
    child.stderr.on('data', keep)
    const timer = setTimeout(() => {
      keep(`\ntimed out after ${timeoutMs} ms`)
      child.kill('SIGTERM')
    }, timeoutMs)
    child.on('error', (error) => {
      clearTimeout(timer)
      resolve({ code: -1, output: String(error) })
    })
    child.on('close', (code) => {
      clearTimeout(timer)
      resolve({ code: code ?? -1, output })
    })
  })
}

export function dockerCompose(nodeDir: string, timeoutMs = COMPOSE_TIMEOUT_MS): ComposeRunner {
  return {
    up: () =>
      runCompose(
        nodeDir,
        ['up', '-d', '--force-recreate', '--wait', 'provider-gateway'],
        timeoutMs,
      ),
    stop: () => runCompose(nodeDir, ['stop', 'provider-gateway'], timeoutMs),
  }
}

async function readOptional(path: string): Promise<string | null> {
  try {
    return await readFile(path, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw new ToolsError('record_failed', `cannot read ${path}`, { cause: error })
  }
}

async function remove(path: string): Promise<void> {
  try {
    await rm(path, { force: true })
  } catch (error) {
    throw new ToolsError('record_failed', `cannot remove ${path}`, { cause: error })
  }
}

async function applicable(decisionId: string, deps: ApplyDeps): Promise<SavedDecision> {
  const saved = await readDecision(deps.dir, decisionId)
  const latest = await readLatest(deps.dir)
  if (latest?.decisionId !== decisionId) {
    throw new ToolsError(
      'decision_superseded',
      `${decisionId} is not the newest decision; the newest is ${latest?.decisionId ?? 'none'}`,
    )
  }
  const { decision } = saved
  if (decision.verdict !== 'serve' || decision.model === null) {
    throw new ToolsError(
      'decision_not_serve',
      `${decisionId} decided ${decision.verdict} (${decision.reason}); there is nothing to apply`,
    )
  }
  const age = Math.floor((deps.now() - Date.parse(saved.decidedAt)) / 1_000)
  if (age > deps.policy.maxDecisionAgeSeconds) {
    throw new ToolsError(
      'decision_stale',
      `${decisionId} is ${age} s old; the policy allows ${deps.policy.maxDecisionAgeSeconds} s`,
    )
  }
  if (decision.policyHash !== providerPolicyHash(deps.policy)) {
    throw new ToolsError(
      'policy_changed',
      `${decisionId} was decided under another provider policy than the file holds now`,
    )
  }
  return saved
}

async function ensureInstalled(model: string, deps: ApplyDeps): Promise<void> {
  const installed = await deps.capacity.ollama.tags()
  if (installed.includes(model)) return
  try {
    await deps.capacity.ollama.pull(model)
  } catch (error) {
    const detail = error instanceof ToolsError ? error.detail : String(error)
    throw new ToolsError(
      'model_unavailable',
      `the model server could not pull ${model}: ${detail}`,
      { cause: error },
    )
  }
}

function verdictText(decision: ServingDecision): string {
  return decision.verdict === 'idle'
    ? `idle (${decision.reason})`
    : `${decision.verdict} ${decision.model}`
}

async function decideAgain(
  saved: SavedDecision,
  model: string,
  deps: ApplyDeps,
): Promise<{ decision: ServingDecision; speed: number }> {
  const speed = await benchmarkModel(model, deps.capacity)
  const capacity = {
    ...saved.capacity,
    speeds: [
      ...saved.capacity.speeds.filter((entry) => entry.model !== model),
      { model, tokensPerSecond: speed, source: 'measured' as const },
    ],
  }
  const decision = decideServing(
    servingMarketOf(saved.snapshot),
    capacity,
    deps.policy,
    deps.catalog,
    saved.current ? { model: saved.current.model } : null,
  )
  if (decision.verdict !== 'serve' || decision.model !== model) {
    throw new ToolsError(
      'decision_changed',
      `${model} measured ${speed} tokens per second; with that speed the function answers ${verdictText(decision)}, so nothing was changed`,
    )
  }
  return { decision, speed }
}

type Written = { hadPrices: boolean; hadEnv: boolean }

async function writeNodeFiles(
  model: string,
  prices: TierPrice[],
  maxInFlight: number,
  nodeDir: string,
): Promise<Written> {
  const oldPrices = await readOptional(pricesPathOf(nodeDir))
  const oldEnv = await readOptional(gatewayEnvPathOf(nodeDir))
  if (oldPrices !== null) {
    await writeTextAtomic(previousPricesPathOf(nodeDir), oldPrices, sharedModes)
  }
  if (oldEnv !== null) {
    await writeTextAtomic(previousGatewayEnvPathOf(nodeDir), oldEnv, sharedModes)
  }
  await writeJsonAtomic(pricesPathOf(nodeDir), { models: { [model]: prices } }, sharedModes)
  await writeTextAtomic(
    gatewayEnvPathOf(nodeDir),
    `PROVIDER_GATEWAY_MAX_IN_FLIGHT=${maxInFlight}\n`,
    sharedModes,
  )
  return { hadPrices: oldPrices !== null, hadEnv: oldEnv !== null }
}

function shown(output: string): string {
  const text = output.trim()
  return text.length > OUTPUT_SHOWN ? `…${text.slice(-OUTPUT_SHOWN)}` : text
}

function gatewayProblem(
  check: GatewayCheck,
  model: string,
  price: string,
  account: string,
): string | null {
  if (!check.reachable) return `the gateway at ${check.url} did not answer: ${check.detail}`
  if (!check.servesModel) return `the gateway at ${check.url} does not list ${model}`
  if (check.referencePrice !== price || check.payTo !== account) {
    const asked =
      check.referencePrice === null
        ? `no price (${check.detail})`
        : `${check.referencePrice} to ${check.payTo}`
    return `the gateway's 402 asks ${asked}; the decision is ${price} to ${account}`
  }
  return null
}

async function checkedGateway(
  model: string,
  referencePrice: string,
  deps: ApplyDeps,
): Promise<{ check: GatewayCheck; problem: string | null }> {
  const tries = deps.checkTries ?? CHECK_TRIES
  const { sleep } = clockOf(deps)
  let check = await checkGateway(deps, model, deps.policy.referenceTierTokens)
  let problem = gatewayProblem(check, model, referencePrice, deps.account)
  for (let attempt = 2; attempt <= tries && problem !== null; attempt += 1) {
    await sleep(CHECK_WAIT_MS)
    check = await checkGateway(deps, model, deps.policy.referenceTierTokens)
    problem = gatewayProblem(check, model, referencePrice, deps.account)
  }
  return { check, problem }
}

async function rollBack(written: Written, deps: ApplyDeps): Promise<string> {
  const { nodeDir } = deps
  if (!written.hadPrices) {
    await remove(pricesPathOf(nodeDir))
    await remove(gatewayEnvPathOf(nodeDir))
    const stopped = await deps.compose.stop()
    if (stopped.code === 0) {
      return 'the new prices were removed and the gateway stopped (rolled back)'
    }
    return `the new prices were removed, but stopping the gateway failed, so the rollback failed: ${shown(stopped.output)}`
  }
  const prices = await readOptional(previousPricesPathOf(nodeDir))
  await writeTextAtomic(pricesPathOf(nodeDir), prices ?? '', sharedModes)
  if (written.hadEnv) {
    const env = await readOptional(previousGatewayEnvPathOf(nodeDir))
    await writeTextAtomic(gatewayEnvPathOf(nodeDir), env ?? '', sharedModes)
  } else {
    await remove(gatewayEnvPathOf(nodeDir))
  }
  const restarted = await deps.compose.up()
  if (restarted.code === 0) {
    return 'the previous prices were put back and the gateway restarted with them (rolled back)'
  }
  return `the previous prices were put back, but restarting the gateway failed, so the rollback failed: ${shown(restarted.output)}`
}

function ownerTodo(changed: boolean, model: string, deps: ApplyDeps): string[] {
  if (!changed) return []
  const name = deps.providerName ?? 'this provider’s ENS name'
  return [
    `Ask the registry admin to set the models record of ${name} to ${model}; until the record lists it, the market cannot find ${model} under this name.`,
  ]
}

export async function applyServing(decisionId: string, deps: ApplyDeps): Promise<AppliedServing> {
  const saved = await applicable(decisionId, deps)
  const model = saved.decision.model as string
  const previous = await readServing(deps.dir)
  await ensureInstalled(model, deps)
  const { decision, speed } = await decideAgain(saved, model, deps)
  const prices = decision.prices as TierPrice[]
  const reference = prices.find(
    (tier) => tier.max_output_tokens === deps.policy.referenceTierTokens,
  ) as TierPrice
  const written = await writeNodeFiles(model, prices, decision.maxInFlight, deps.nodeDir)
  const started = await deps.compose.up()
  let failure: string | null = null
  let gateway: GatewayCheck | null = null
  if (started.code !== 0) {
    failure = `docker compose up answered ${started.code}: ${shown(started.output)}`
  } else {
    const checked = await checkedGateway(model, reference.amount, deps)
    gateway = checked.check
    failure = checked.problem
  }
  if (failure !== null) {
    const rolled = await rollBack(written, deps)
    throw new ToolsError('apply_failed', `${failure}; ${rolled}`)
  }
  const changed = previous?.model !== model
  await writeServing(deps.dir, {
    model,
    prices,
    maxInFlight: decision.maxInFlight,
    decisionId,
    expected: decision.expected as { callsPerHour: string; profitPerHour: string },
    costPerHourUsdc: formatUsdc(deps.policy.costPerHour),
    appliedAt: new Date(deps.now()).toISOString(),
  })
  return {
    decisionId,
    model,
    previousModel: previous?.model ?? null,
    changed,
    prices,
    maxInFlight: decision.maxInFlight,
    measuredTokensPerSecond: speed,
    pricesPath: pricesPathOf(deps.nodeDir),
    gateway: gateway as GatewayCheck,
    ownerTodo: ownerTodo(changed, model, deps),
  }
}
