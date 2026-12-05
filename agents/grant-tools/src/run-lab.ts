import { mkdir, readFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { runHeadless } from './headless.ts'
import {
  EXIT_CONFIG,
  EXIT_NOT_COMPLETED,
  exitCodeOf,
  removeIfPresent,
  runSettings,
  signalCatcher,
  stopper,
  takeRunLock,
  unattendedPrompt,
} from './unattended.ts'

const EXIT_POSTED = 0
const EXIT_NOTHING_POSTED = 4

const stop = stopper('run-lab')

function taskFileArgument(): string {
  const flag = process.argv.indexOf('--task')
  const path = flag >= 0 ? process.argv[flag + 1] : process.env.AGENT_TASK_FILE
  if (!path?.trim())
    return stop(EXIT_CONFIG, 'name the task file with --task <file> or AGENT_TASK_FILE')
  return resolve(path)
}

async function taskText(path: string): Promise<string> {
  try {
    const text = (await readFile(path, 'utf8')).trim()
    if (text) return text
  } catch (error) {
    stop(
      EXIT_CONFIG,
      `the task file ${path} cannot be read: ${(error as NodeJS.ErrnoException).code}`,
    )
  }
  return stop(EXIT_CONFIG, `the task file ${path} is empty`)
}

const taskFile = taskFileArgument()
const task = await taskText(taskFile)
const { config, env, maxTurns, timeoutMs, killGraceMs } = runSettings('lab', process.env, stop)
await mkdir(config.dataDir, { recursive: true, mode: 0o700 })
const runLock = join(config.dataDir, 'lab-run.lock')
await takeRunLock(runLock, 'run-lab', 'lab run', stop)
const { controller, caught } = signalCatcher()
let exitCode = EXIT_NOT_COMPLETED
try {
  const run = await runHeadless({
    role: 'lab',
    prompt: `${task}\n\n${unattendedPrompt}`,
    env,
    config,
    claudeBin: env.CLAUDE_BIN,
    model: env.AGENT_MODEL,
    maxTurns,
    timeoutMs,
    killGraceMs,
    signal: controller.signal,
  })
  const ok = (tool: string) =>
    run.toolCalls.filter((call) => call.tool === tool && call.ok === true)
  const refused = run.toolCalls.filter((call) => call.tool === 'paid_call' && call.ok === false)
  const posted = ok('post_result').length > 0
  process.stdout.write(
    `${JSON.stringify(
      {
        completed: run.completed,
        serverConnected: run.serverConnected,
        taskFile,
        toolCalls: run.toolCalls.length,
        paidCalls: ok('paid_call').length,
        refusedPaidCalls: refused.map((call) => call.reason),
        reportBuilt: ok('build_report').length > 0,
        resultPosted: posted,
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
  exitCode = exitCodeOf(run, caught(), () => posted, {
    done: EXIT_POSTED,
    nothing: EXIT_NOTHING_POSTED,
  })
} finally {
  await removeIfPresent(runLock)
}
process.exit(exitCode)
