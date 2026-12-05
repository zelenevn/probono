import { open, readFile, unlink } from 'node:fs/promises'
import {
  ConfigError,
  type Env,
  loadConfig,
  type Role,
  type ServerConfig,
  toolsEnv,
  wholeNumber,
} from './config.ts'
import type { HeadlessRun } from './headless.ts'

export const EXIT_NOT_COMPLETED = 1
export const EXIT_CONFIG = 2
export const EXIT_LOCKED = 3
export const EXIT_TIMED_OUT = 5
export const signalExits: Record<string, number> = { SIGINT: 130, SIGTERM: 143 }

export const unattendedPrompt =
  'No person is available to answer questions or approve anything during this run, so decide on your own and finish. End with the report described in your instructions.'

export type RunSettings = {
  config: ServerConfig
  env: Env
  maxTurns: number
  timeoutMs: number
  killGraceMs: number
}

export type Stop = (code: number, message: string) => never

export function stopper(label: string): Stop {
  return (code, message) => {
    process.stderr.write(`${label}: ${message}\n`)
    process.exit(code)
  }
}

export function runSettings(role: Role, source: Env, stop: Stop): RunSettings {
  const env: Env = { ...source, AGENT_ROLE: role }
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

export async function removeIfPresent(path: string): Promise<void> {
  try {
    await unlink(path)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
}

export async function takeRunLock(
  path: string,
  label: string,
  what: string,
  stop: Stop,
  retry = true,
): Promise<void> {
  try {
    const handle = await open(path, 'wx', 0o600)
    await handle.writeFile(`${process.pid}\n`)
    await handle.close()
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
    const holder = await holderOf(path)
    if (retry && holder !== null && !isRunning(holder)) {
      process.stderr.write(
        `${label}: ${path} was left by process ${holder}, which is not running; taking it over\n`,
      )
      await removeIfPresent(path)
      return takeRunLock(path, label, what, stop, false)
    }
    stop(EXIT_LOCKED, `another ${what} (process ${holder ?? 'unknown'}) holds ${path}`)
  }
}

export function signalCatcher(): { controller: AbortController; caught: () => string | null } {
  const controller = new AbortController()
  let caught: string | null = null
  for (const name of Object.keys(signalExits)) {
    process.once(name, () => {
      caught = name
      controller.abort()
    })
  }
  return { controller, caught: () => caught }
}

export function exitCodeOf(
  run: HeadlessRun,
  signal: string | null,
  succeeded: (run: HeadlessRun) => boolean,
  codes: { done: number; nothing: number },
): number {
  if (signal) return signalExits[signal] ?? EXIT_NOT_COMPLETED
  if (run.timedOut) return EXIT_TIMED_OUT
  if (!run.completed) return EXIT_NOT_COMPLETED
  return succeeded(run) ? codes.done : codes.nothing
}
