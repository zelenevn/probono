import { type ConnectionPlace, connectedEnv, ToolsError } from '@probono/tools'
import { type Backend, liveBackend } from './backend.ts'
import { ConfigError, type Env, loadConfig, presentOrUnreadable, toolsEnv } from './config.ts'
import { appendDecision } from './decision-log.ts'
import { toolsByRole } from './server.ts'
import { SessionLimits } from './session.ts'
import type { Runtime } from './tools.ts'

export type RuntimeOptions = { connected?: boolean }

export function createRuntime(env: Env, backend?: Backend, options: RuntimeOptions = {}): Runtime {
  const config = loadConfig(env)
  return {
    role: config.role,
    connected: options.connected ?? true,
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

export function startRuntime(env: Env, place: ConnectionPlace = {}, backend?: Backend): Runtime {
  let filled: Env
  try {
    filled = connectedEnv(env, place)
  } catch (error) {
    if (error instanceof ToolsError) throw new ConfigError(error.detail)
    throw error
  }
  const account = filled.AGENT_ACCOUNT_ID?.trim()
  const connected = account !== undefined && account.length > 0 && !account.includes('xxxxx')
  return createRuntime(filled, backend, { connected })
}
