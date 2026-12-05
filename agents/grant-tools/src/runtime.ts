import { type Backend, liveBackend } from './backend.ts'
import { type Env, loadConfig, presentOrUnreadable, toolsEnv } from './config.ts'
import { appendDecision } from './decision-log.ts'
import { toolsByRole } from './server.ts'
import { SessionLimits } from './session.ts'
import type { Runtime } from './tools.ts'

export function createRuntime(env: Env, backend?: Backend): Runtime {
  const config = loadConfig(env)
  return {
    role: config.role,
    tools: toolsByRole[config.role],
    backend: backend ?? liveBackend({ env: toolsEnv(env, config) }),
    config,
    session: new SessionLimits(
      config.sessionMaxUnits,
      config.sessionMaxCalls,
      config.sessionMaxTinybar,
    ),
    isPaused: () => presentOrUnreadable(config.pauseFile),
    record: (decision) => appendDecision(config.decisionLog, decision, config.secrets),
  }
}
