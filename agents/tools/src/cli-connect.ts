import { parseArgs } from 'node:util'
import { assertTestnet, type CliContext, configured, UsageError } from './cli-support.ts'
import { clockOf, type Sleep } from './clock.ts'
import { type ConnectionRole, isConnectionRole, ROLE_ENV } from './connection.ts'
import { ToolsError } from './errors.ts'
import {
  advancePairing,
  PAIRING_POLL_MS,
  type PairingDeps,
  type PairingState,
  startPairing,
} from './pairing.ts'

export const connectUsage = `  probono connect --role <lab|donor|provider|buyer> [--new] [--key-dir <folder>]
  probono connect --status [--role <role>]`

const options = {
  role: { type: 'string' },
  new: { type: 'boolean' },
  status: { type: 'boolean' },
  'key-dir': { type: 'string' },
} as const

type Values = ReturnType<
  typeof parseArgs<{ options: typeof options; allowPositionals: true }>
>['values']

export const connectCommands = new Set(['connect'])

export type ConnectContext = CliContext & { pairing?: PairingDeps & { sleep?: Sleep } }

export const FINGERPRINT_WARNING =
  'continue in the browser only if you started this command yourself and the page shows the same fingerprint'

export function parseConnectArgs(args: string[]): Values {
  const { values, positionals } = parseArgs({ args, options, allowPositionals: true, strict: true })
  if (positionals.length > 1) throw new UsageError(`unexpected argument ${positionals[1]}`)
  if (values.status) {
    if (values.new || values['key-dir'] !== undefined) {
      throw new UsageError('--status takes only --role')
    }
  } else if (values.role === undefined) {
    throw new UsageError('--role is required')
  }
  return values
}

function roleOf(values: Values, context: CliContext): ConnectionRole {
  const role = values.role ?? configured(context.env, ROLE_ENV)
  if (!isConnectionRole(role)) {
    throw new UsageError('--role must be lab, donor, provider or buyer')
  }
  return role
}

type Connected = Extract<PairingState, { state: 'connected' }>

function nameLine(state: Connected): string | null {
  const { connection, application, pairing } = state
  if (connection.ensName) return connection.ensName
  if (application?.status === 'rejected') {
    return `rejected: ${application.rejectionReason ?? 'no reason given'}`
  }
  if (pairing?.applicationId) {
    const status = application?.status ?? pairing.status
    return `${application?.ensName || 'asked for'}: application ${pairing.applicationId} is ${status}`
  }
  if (connection.role === 'buyer') return null
  return 'not applied for yet: apply on the page the link opened'
}

export function printPairingState(state: PairingState, print: (line: string) => void): void {
  if (state.state === 'not_connected') {
    print(`state       not connected: no connection and no pairing in progress at ${state.path}`)
    return
  }
  if (state.state === 'expired') {
    print(`state       expired: pairing ${state.pending.code} got no account in 15 minutes`)
    print(`next        run probono connect --role ${state.pending.role} again`)
    return
  }
  if (state.state === 'waiting') {
    print('state       waiting for the wallet')
    print(`link        ${state.pending.url}`)
    print(`code        ${state.pending.code}`)
    print(`fingerprint ${state.pending.fingerprint}`)
    print(`expires     ${state.pending.expiresAt}`)
    return
  }
  const { connection } = state
  print('state       connected')
  print(`account     ${connection.accountId} (owner ${connection.ownerAccount})`)
  print(`key file    ${connection.keyFile}`)
  print(`connection  ${state.path}`)
  const name = nameLine(state)
  if (name) print(`name        ${name}`)
}

function isPassing(error: unknown): error is ToolsError {
  return (
    error instanceof ToolsError &&
    (error.reason === 'platform_unreachable' || error.reason === 'mirror_error')
  )
}

function waitingNote(state: Connected): string {
  const id = state.pairing?.applicationId
  const after = '(Ctrl-C to stop; probono connect --status looks again)'
  if (!id) return `for the application on the page the link opened ${after}`
  return `application ${id} is ${state.application?.status ?? 'submitted'}; waiting for the name ${after}`
}

async function runConnect(values: Values, context: ConnectContext): Promise<void> {
  const role = roleOf(values, context)
  const deps: PairingDeps = { fetch: context.fetch, ...context.pairing }
  const print = context.stdout
  const { sleep } = clockOf(context.pairing ?? {})
  const started = await startPairing(
    context.env,
    role,
    { replace: values.new === true, keysDir: values['key-dir'] },
    deps,
  )
  const { pending } = started
  if (started.replaced) print(`kept        the old connection as ${started.replaced}`)
  print(`link        ${pending.url}`)
  print(`code        ${pending.code}`)
  print(`fingerprint ${pending.fingerprint}`)
  print(`key file    ${pending.keyFile} (mode 0600)`)
  print(`warning     ${FINGERPRINT_WARNING}`)
  print(`waiting     for the wallet; the code expires at ${pending.expiresAt}`)
  let lastNote = ''
  for (;;) {
    let state: PairingState
    try {
      state = await advancePairing(context.env, role, deps)
    } catch (error) {
      if (!isPassing(error)) throw error
      context.stderr(`warning     ${error.detail}; trying again`)
      await sleep(PAIRING_POLL_MS)
      continue
    }
    if (state.state === 'expired' || state.state === 'not_connected') {
      throw new ToolsError(
        'pairing_expired',
        `pairing ${pending.code} got no account in 15 minutes; run probono connect --role ${role} again`,
      )
    }
    if (state.state === 'connected') {
      if (state.saved) {
        print(`account     ${state.connection.accountId} (owner ${state.connection.ownerAccount})`)
        print(`key file    ${state.connection.keyFile}`)
        print(`connection  ${state.path} (mode 0600)`)
      }
      if (state.connection.ensName) {
        print(`name        ${state.connection.ensName}`)
        return
      }
      if (state.connection.role === 'buyer') return
      if (state.application?.status === 'rejected') {
        throw new ToolsError(
          'name_rejected',
          `application ${state.pairing?.applicationId} was rejected: ${state.application.rejectionReason ?? 'no reason given'}`,
        )
      }
      const note = waitingNote(state)
      if (note !== lastNote) print(`waiting     ${note}`)
      lastNote = note
    }
    await sleep(PAIRING_POLL_MS)
  }
}

async function runStatus(values: Values, context: ConnectContext): Promise<void> {
  const role = roleOf(values, context)
  const state = await advancePairing(context.env, role, {
    fetch: context.fetch,
    ...context.pairing,
  })
  printPairingState(state, context.stdout)
}

export async function runConnectCommand(values: Values, context: ConnectContext): Promise<void> {
  assertTestnet(context.env)
  if (values.status) return runStatus(values, context)
  return runConnect(values, context)
}
