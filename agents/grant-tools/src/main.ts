import { existsSync } from 'node:fs'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { liveBackend } from './backend.ts'
import { ConfigError, loadConfig, toolsEnv } from './config.ts'
import { appendDecision } from './decision-log.ts'
import { createToolServer, toolsByRole } from './server.ts'
import { SessionLimits } from './session.ts'

function fail(message: string): never {
  process.stderr.write(`probono tools server: ${message}\n`)
  process.exit(1)
}

function start() {
  try {
    return loadConfig(process.env)
  } catch (error) {
    if (error instanceof ConfigError) fail(error.message)
    throw error
  }
}

const config = start()
const runtime = {
  role: config.role,
  tools: toolsByRole[config.role],
  backend: liveBackend({ env: toolsEnv(process.env, config) }),
  config,
  session: new SessionLimits(config.sessionMaxUnits, config.sessionMaxCalls),
  isPaused: () => existsSync(config.pauseFile),
  record: async (decision: Parameters<typeof appendDecision>[1]) => {
    try {
      await appendDecision(config.decisionLog, decision, config.secrets)
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error)
      process.stderr.write(
        `probono tools server: the decision log could not be written: ${reason}\n`,
      )
    }
  },
}

await createToolServer(runtime).connect(new StdioServerTransport())
process.stderr.write(
  `${JSON.stringify({
    msg: 'serving over stdio',
    role: config.role,
    tools: runtime.tools.map((tool) => tool.name),
    decisionLog: config.decisionLog,
    pauseFile: config.pauseFile,
  })}\n`,
)
