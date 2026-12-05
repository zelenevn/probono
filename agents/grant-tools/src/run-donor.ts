import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { presentOrUnreadable } from './config.ts'
import { runHeadless } from './headless.ts'
import {
  EXIT_LOCKED,
  EXIT_NOT_COMPLETED,
  exitCodeOf,
  removeIfPresent,
  runSettings,
  signalCatcher,
  stopper,
  takeRunLock,
  unattendedPrompt,
} from './unattended.ts'

const EXIT_GAVE = 0
const EXIT_NOTHING_FUNDED = 4

const prompt = `Run one funding round now, from start to finish. ${unattendedPrompt}`

const stop = stopper('run-donor')
const { config, env, maxTurns, timeoutMs, killGraceMs } = runSettings('donor', process.env, stop)
await mkdir(config.dataDir, { recursive: true, mode: 0o700 })
const fundingLock = `${env.PROBONO_DONATIONS_PATH}.lock`
if (presentOrUnreadable(fundingLock)) {
  stop(EXIT_LOCKED, `the funding lock ${fundingLock} is held by another run, or cannot be checked`)
}
const runLock = join(config.dataDir, 'donor-run.lock')
await takeRunLock(runLock, 'run-donor', 'donor run', stop)
const { controller, caught } = signalCatcher()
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
  exitCode = exitCodeOf(run, caught(), () => gifts.length > 0, {
    done: EXIT_GAVE,
    nothing: EXIT_NOTHING_FUNDED,
  })
} finally {
  await removeIfPresent(runLock)
}
process.exit(exitCode)
