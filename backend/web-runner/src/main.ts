import { describeNames, nameResolverFrom } from '@probono/tools'
import { errorMessage } from './errors.ts'
import { mirrorAccountKeyReader } from './mirror-account.ts'
import { createQuoter } from './quotes.ts'
import { createRunnerServer } from './server.ts'
import { createSessions } from './sessions.ts'
import { loadSettings } from './settings.ts'

function start(): void {
  const settings = loadSettings(process.env)
  const resolve = nameResolverFrom(process.env)
  const sessions = createSessions({
    allowedDomains: settings.allowedDomains,
    readAccountKey: mirrorAccountKeyReader({ mirrorNodeUrl: settings.mirrorNodeUrl }),
  })
  const server = createRunnerServer({
    allowedOrigins: settings.allowedOrigins,
    sessions,
    quote: createQuoter({ resolve }),
  })
  server.listen(settings.port, settings.host, () => {
    console.log(
      `web runner on http://${settings.host}:${settings.port}, ` +
        `sign-in for ${settings.allowedDomains.join(', ')}, ` +
        `names resolved with ${describeNames(settings.names)}`,
    )
  })
  const stop = () => server.close()
  process.once('SIGINT', stop)
  process.once('SIGTERM', stop)
}

try {
  start()
} catch (error) {
  console.error(`refusing to start: ${errorMessage(error)}`)
  process.exitCode = 1
}
