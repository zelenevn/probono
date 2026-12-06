import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { ConfigError } from './config.ts'
import { startRuntime } from './runtime.ts'
import { createToolServer } from './server.ts'

function start() {
  try {
    return startRuntime(process.env)
  } catch (error) {
    if (!(error instanceof ConfigError)) throw error
    process.stderr.write(`probono tools server: ${error.message}\n`)
    process.exit(1)
  }
}

const runtime = start()
await createToolServer(runtime).connect(new StdioServerTransport())
process.stderr.write(
  `${JSON.stringify({
    msg: 'serving over stdio',
    role: runtime.config.role,
    connected: runtime.connected !== false,
    names: runtime.config.names,
    tools: runtime.tools.map((tool) => tool.name),
    dataDir: runtime.config.dataDir,
    decisionLog: runtime.config.decisionLog,
    pauseFile: runtime.config.pauseFile,
  })}\n`,
)
