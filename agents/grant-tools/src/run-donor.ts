import { mkdir, open, readFile, unlink } from 'node:fs/promises'
import { join } from 'node:path'
import {
  ConfigError,
  type Env,
  loadConfig,
  presentOrUnreadable,
  type ServerConfig,
  toolsEnv,
  wholeNumber,
} from './config.ts'
import { type HeadlessRun, runHeadless } from './headless.ts'

const EXIT_GAVE = 0
const EXIT_NOT_COMPLETED = 1
const EXIT_CONFIG = 2
const EXIT_LOCKED = 3
const EXIT_NOTHING_FUNDED = 4
const EXIT_TIMED_OUT = 5
const signalExits: Record<string, number> = { SIGINT: 130, SIGTERM: 143 }

const prompt = [
  'Run one funding round now, from start to finish.',
  'No person is available to answer questions or approve anything during this run, so decide on your own and finish.',
  'End with the report described in your instructions.',
].join(' ')

type Settings = {
  config: ServerConfig
  env: Env
  maxTurns: number
  timeoutMs: number
  killGraceMs: number
}

function stop(code: number, message: string): never {
  process.stderr.write(`run-donor: ${message}\n`)
  process.exit(code)
}

function settings(): Settings {
  const env: Env = { ...process.env, AGENT_ROLE: 'donor' }
  try {
    const config = loadConfig(env)
    const merged: Env = { ...toolsEnv(env, config), AGENT_DATA_DIR: config.dataDir }
    return {
      config,
      env: merged,
      maxTurns: wholeNumber(env, 'AGENT_MAX_TURNS', 40, 1),
      timeoutMs: wholeNumber(env, 'AGENT_RUN_TIMEOUT_SECONDS', 1800, 1) * 1000,
      killGraceMs: wholeNumber(env, 'AGENT_KILL_GRACE_SECONDS', 10, 0) * 1000,
    }
  } catch (error) {
    if (error instanceof ConfigError) stop(EXIT_CONFIG, error.message)
    throw error
  }
}

function isRunning(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM'
  }
}

async function holderOf(path: string): Promise<number | null> {
  const pid = Number((await readFile(path, 'utf8').catch(() => '')).trim())
  return Number.isSafeInteger(pid) && pid > 0 ? pid : null
}

async function removeIfPresent(path: string): Promise<void> {
  try {
    await unlink(path)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
}

async function takeRunLock(path: string, retry = true): Promise<void> {
  try {
    const handle = await open(path, 'wx', 0o600)
    await handle.writeFile(`${process.pid}\n`)
    await handle.close()
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
    const holder = await holderOf(path)
    if (retry && holder !== null && !isRunning(holder)) {
      process.stderr.write(
        `run-donor: ${path} was left by process ${holder}, which is not running; taking it over\n`,
      )
      await removeIfPresent(path)
      return takeRunLock(path, false)
    }
    stop(EXIT_LOCKED, `another donor run (process ${holder ?? 'unknown'}) holds ${path}`)
  }
}

function exitCodeOf(run: HeadlessRun, signal: string | null): number {
  if (signal) return signalExits[signal] ?? EXIT_NOT_COMPLETED
  if (run.timedOut) return EXIT_TIMED_OUT
  if (!run.completed) return EXIT_NOT_COMPLETED
  const gave = run.toolCalls.some((call) => call.tool === 'fund_grant' && call.ok === true)
  return gave ? EXIT_GAVE : EXIT_NOTHING_FUNDED
}

const { config, env, maxTurns, timeoutMs, killGraceMs } = settings()
await mkdir(config.dataDir, { recursive: true, mode: 0o700 })
const fundingLock = `${env.PROBONO_DONATIONS_PATH}.lock`
if (presentOrUnreadable(fundingLock)) {
  stop(EXIT_LOCKED, `the funding lock ${fundingLock} is held by another run, or cannot be checked`)
}
const runLock = join(config.dataDir, 'donor-run.lock')
await takeRunLock(runLock)
const controller = new AbortController()
let caught: string | null = null
for (const name of Object.keys(signalExits)) {
  process.once(name, () => {
    caught = name
    controller.abort()
  })
}
let exitCode = EXIT_NOT_COMPLETED
try {
  const run = await runHeadless({
    role: 'donor',
    prompt,
    env,
    config,
    claudeBin: env.CLAUDE_BIN,
    model: env.AGENT_MODEL,
    maxTurns,
    timeoutMs,
    killGraceMs,
    signal: controller.signal,
  })
  const gifts = run.toolCalls.filter((call) => call.tool === 'fund_grant' && call.ok === true)
  process.stdout.write(
    `${JSON.stringify(
      {
        completed: run.completed,
        serverConnected: run.serverConnected,
        toolCalls: run.toolCalls.length,
        gifts: gifts.length,
        timedOut: run.timedOut,
        interrupted: run.interrupted,
        turns: run.turns,
        costUsd: run.costUsd,
        report: run.reportPath,
        decisionLog: config.decisionLog,
      },
      null,
      2,
    )}\n`,
  )
  exitCode = exitCodeOf(run, caught)
} finally {
  await removeIfPresent(runLock)
}
process.exit(exitCode)
