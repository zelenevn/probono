import { existsSync } from 'node:fs'
import { mkdir, open, unlink } from 'node:fs/promises'
import { join } from 'node:path'
import { ConfigError, type Env, loadConfig, type ServerConfig, toolsEnv } from './config.ts'
import { runHeadless } from './headless.ts'

export const EXIT_COMPLETED = 0
export const EXIT_NOT_COMPLETED = 1
export const EXIT_CONFIG = 2
export const EXIT_LOCKED = 3

const prompt = [
  'Run one funding round now, from start to finish.',
  'No person is available to answer questions or approve anything during this run, so decide on your own and finish.',
  'End with the report described in your instructions.',
].join(' ')

function stop(code: number, message: string): never {
  process.stderr.write(`run-donor: ${message}\n`)
  process.exit(code)
}

function settings(): { config: ServerConfig; env: Env } {
  const env: Env = { ...process.env, AGENT_ROLE: 'donor' }
  try {
    const config = loadConfig(env)
    const merged: Env = { ...toolsEnv(env, config), AGENT_DATA_DIR: config.dataDir }
    return { config, env: merged }
  } catch (error) {
    if (error instanceof ConfigError) stop(EXIT_CONFIG, error.message)
    throw error
  }
}

async function takeRunLock(path: string): Promise<void> {
  try {
    const handle = await open(path, 'wx', 0o600)
    await handle.writeFile(`${process.pid}\n`)
    await handle.close()
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
      stop(
        EXIT_LOCKED,
        `another donor run holds ${path}; if none is running, the lock is stale and can be removed`,
      )
    }
    throw error
  }
}

const { config, env } = settings()
await mkdir(config.dataDir, { recursive: true, mode: 0o700 })
const fundingLock = `${env.PROBONO_DONATIONS_PATH}.lock`
if (existsSync(fundingLock))
  stop(EXIT_LOCKED, `the funding lock ${fundingLock} is held by another run`)
const runLock = join(config.dataDir, 'donor-run.lock')
await takeRunLock(runLock)
let exitCode = EXIT_NOT_COMPLETED
try {
  const run = await runHeadless({
    role: 'donor',
    prompt,
    env,
    config,
    claudeBin: env.CLAUDE_BIN,
    model: env.AGENT_MODEL,
    maxTurns: env.AGENT_MAX_TURNS ? Number(env.AGENT_MAX_TURNS) : undefined,
    timeoutMs: env.AGENT_RUN_TIMEOUT_SECONDS
      ? Number(env.AGENT_RUN_TIMEOUT_SECONDS) * 1000
      : undefined,
  })
  process.stdout.write(
    `${JSON.stringify(
      {
        completed: run.completed,
        turns: run.turns,
        costUsd: run.costUsd,
        report: run.reportPath,
        decisionLog: config.decisionLog,
      },
      null,
      2,
    )}\n`,
  )
  exitCode = run.completed ? EXIT_COMPLETED : EXIT_NOT_COMPLETED
} finally {
  await unlink(runLock).catch(() => undefined)
}
process.exit(exitCode)
