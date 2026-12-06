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
  const runtime: Runtime = {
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
    isPaused: () => presentOrUnreadable(runtime.config.pauseFile),
    record: (decision) =>
      appendDecision(runtime.config.decisionLog, decision, runtime.config.secrets),
  }
  return runtime
}

const watched = [
  'AGENT_ACCOUNT_ID',
  'AGENT_ACCOUNT_KEY',
  'AGENT_ENS_NAME',
  'POLICY_SIGNER_URL',
  'PROBONO_POLICY_KEY',
  'PROBONO_PLATFORM_API_URL',
]

function present(env: Env, name: string): boolean {
  const value = env[name]?.trim()
  return value !== undefined && value.length > 0 && !value.includes('xxxxx')
}

function filledFrom(env: Env, place: ConnectionPlace): Env {
  try {
    return connectedEnv(env, place)
  } catch (error) {
    if (error instanceof ToolsError) throw new ConfigError(error.detail)
    throw error
  }
}

function settled(env: Env): boolean {
  if (!present(env, 'AGENT_ACCOUNT_ID')) return false
  return env.AGENT_ROLE?.trim() === 'buyer' || present(env, 'AGENT_ENS_NAME')
}

function fingerprint(env: Env): string {
  return JSON.stringify(watched.map((name) => env[name] ?? null))
}

export function startRuntime(env: Env, place: ConnectionPlace = {}, backend?: Backend): Runtime {
  let filled = filledFrom(env, place)
  const runtime = createRuntime(filled, backend, { connected: present(filled, 'AGENT_ACCOUNT_ID') })
  runtime.refresh = () => {
    if (settled(filled)) return
    const next = filledFrom(env, place)
    if (fingerprint(next) === fingerprint(filled)) return
    const config = loadConfig(next)
    filled = next
    runtime.config = config
    runtime.connected = present(next, 'AGENT_ACCOUNT_ID')
    if (!backend) runtime.backend = liveBackend({ env: toolsEnv(next, config) })
  }
  return runtime
}
