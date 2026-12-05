import { parseArgs } from 'node:util'
import type { NameResolver, Namespace } from '@probono/tools'
import type { ApplicationRecord, Decision, Role } from './application-store.ts'
import { errorMessage, HttpError, isRecord } from './http.ts'

export type AdminApi = {
  list(): Promise<ApplicationRecord[]>
  decide(id: string, decision: Decision): Promise<unknown>
}

export type Admitted = { ok: boolean; output: string }

export type AdminDeps = {
  api: AdminApi
  resolveName: NameResolver
  admit: (args: string[]) => Promise<Admitted>
  sleep: (ms: number) => Promise<void>
  stdout: (line: string) => void
  stderr: (line: string) => void
  waitTries?: number
  waitMs?: number
}

const namespaces: Record<Role, Namespace> = { lab: 'labs', donor: 'donors', provider: 'providers' }
const sentTransaction = /Sent https:\/\/sepolia\.etherscan\.io\/tx\/(0x[0-9a-f]{64})/
const DEFAULT_WAIT_TRIES = 36
const DEFAULT_WAIT_MS = 5_000

const usage = `Usage:
  npm run admin -- list
  npm run admin -- show <id>
  npm run admin -- reject <id> --reason <text>
  npm run admin -- approve <id> [--dry-run] [--ens-transaction 0x…]`

class CommandError extends Error {
  override name = 'CommandError'
}

function fail(detail: string): never {
  throw new CommandError(detail)
}

async function find(deps: AdminDeps, id: string | undefined): Promise<ApplicationRecord> {
  if (!id) fail('missing <id>')
  const record = (await deps.api.list()).find((entry) => entry.id === id)
  if (!record) fail(`no application ${id}`)
  return record
}

function admitArgs(record: ApplicationRecord, dryRun: boolean): string[] {
  const args = ['admit', namespaces[record.role], record.label, '--account', record.agentAccount]
  if (record.role === 'provider') {
    args.push('--endpoint', `openai=${record.form.endpoint ?? ''}`)
    args.push('--models', record.form.models ?? '', '--status', 'active')
  }
  if (dryRun) args.push('--dry-run')
  return args
}

function report(deps: AdminDeps, done: string[], notDone: string[]): void {
  deps.stderr(`done: ${done.length > 0 ? done.join('; ') : 'nothing'}`)
  deps.stderr(`not done: ${notDone.join('; ')}`)
}

async function waitForName(deps: AdminDeps, record: ApplicationRecord): Promise<boolean> {
  const tries = deps.waitTries ?? DEFAULT_WAIT_TRIES
  for (let attempt = 0; attempt < tries; attempt += 1) {
    if (attempt > 0) await deps.sleep(deps.waitMs ?? DEFAULT_WAIT_MS)
    try {
      const resolved = await deps.resolveName(record.ensName, namespaces[record.role])
      if (resolved?.account === record.agentAccount) return true
    } catch (error) {
      deps.stderr(`reading ${record.ensName} failed, trying again: ${errorMessage(error)}`)
    }
  }
  return false
}

async function alreadyIssued(
  deps: AdminDeps,
  record: ApplicationRecord,
  dryRun: boolean,
  transaction: string | null,
): Promise<number> {
  const found = `${record.ensName} already resolves to ${record.agentAccount}, the agent account`
  if (dryRun) {
    deps.stdout(`${found}; dry run: would mark ${record.id} name_issued`)
    return 0
  }
  try {
    await deps.api.decide(record.id, { decision: 'name_issued', ensTransaction: transaction })
  } catch (error) {
    report(deps, [], [`marking ${record.id} name_issued failed: ${errorMessage(error)}`])
    return 1
  }
  deps.stdout(`${found}; ${record.id} marked name_issued`)
  deps.stdout(
    transaction
      ? `recorded the ENS transaction ${transaction}`
      : 'the ENS transaction is not known and was recorded as null; pass --ens-transaction 0x… to record it',
  )
  return 0
}

async function approve(
  deps: AdminDeps,
  id: string | undefined,
  dryRun: boolean,
  givenTransaction: string | null,
): Promise<number> {
  const record = await find(deps, id)
  if (record.status !== 'submitted' && record.status !== 'approved') {
    fail(`application ${record.id} is ${record.status}; only submitted or approved can be approved`)
  }
  const resolved = await deps.resolveName(record.ensName, namespaces[record.role])
  if (resolved?.account === record.agentAccount && record.status === 'approved') {
    return alreadyIssued(deps, record, dryRun, givenTransaction ?? record.ensTransaction)
  }
  if (resolved) {
    const agent =
      resolved.account === record.agentAccount
        ? 'the agent account'
        : `not the agent account ${record.agentAccount}`
    report(
      deps,
      [],
      [
        `${record.ensName} already resolves to ${resolved.account}, ${agent}, while the application is ${record.status}; nothing changed`,
      ],
    )
    return 1
  }
  deps.stdout(`${record.ensName} is free`)
  const done: string[] = []
  if (dryRun) {
    deps.stdout(`dry run: would mark ${record.id} approved`)
  } else if (record.status === 'submitted') {
    await deps.api.decide(record.id, { decision: 'approve' })
    done.push(`${record.id} marked approved`)
    deps.stdout(`${record.id} marked approved`)
  }
  const admitted = await deps.admit(admitArgs(record, dryRun))
  if (!admitted.ok) {
    report(deps, done, [
      `the name ${record.ensName} was not admitted in ENS; see the registrar output above`,
    ])
    return 1
  }
  if (dryRun) {
    deps.stdout('dry run: the ENS write was simulated; nothing changed')
    return 0
  }
  const transaction = sentTransaction.exec(admitted.output)?.[1]
  if (!transaction) {
    report(deps, done, ['no ENS transaction was found in the registrar output; check ENS by hand'])
    return 1
  }
  done.push(`${record.ensName} admitted in ENS with ${transaction}`)
  try {
    await deps.api.decide(record.id, { decision: 'ens_transaction', ensTransaction: transaction })
  } catch (error) {
    report(deps, done, [
      `saving ${transaction} on ${record.id} failed: ${errorMessage(error)}; rerun approve with --ens-transaction ${transaction}`,
    ])
    return 1
  }
  done.push(`${transaction} saved on ${record.id}`)
  if (!(await waitForName(deps, record))) {
    report(deps, done, [
      `${record.ensName} does not yet resolve to ${record.agentAccount}; not marked name_issued`,
    ])
    return 1
  }
  try {
    await deps.api.decide(record.id, { decision: 'name_issued', ensTransaction: transaction })
  } catch (error) {
    report(deps, done, [`marking ${record.id} name_issued failed: ${errorMessage(error)}`])
    return 1
  }
  deps.stdout(`${record.id} marked name_issued with ${transaction}`)
  return 0
}

function ensTransaction(values: { 'ens-transaction'?: string }): string | null {
  const text = values['ens-transaction']
  if (text === undefined) return null
  if (!/^0x[0-9a-f]{64}$/.test(text)) fail('--ens-transaction must be a transaction hash like 0x…')
  return text
}

function line(record: ApplicationRecord): string {
  return `${record.id}  ${record.status.padEnd(11)}  ${record.role.padEnd(8)}  ${record.ensName}  agent=${record.agentAccount}  owner=${record.ownerAccount}  ${record.submittedAt}`
}

export async function runAdmin(argv: string[], deps: AdminDeps): Promise<number> {
  try {
    const { values, positionals } = parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        reason: { type: 'string' },
        'dry-run': { type: 'boolean' },
        'ens-transaction': { type: 'string' },
      },
    })
    const [command, id] = positionals
    switch (command) {
      case undefined:
        deps.stdout(usage)
        return 0
      case 'list': {
        const records = await deps.api.list()
        if (records.length === 0) deps.stdout('no applications')
        for (const record of records) deps.stdout(line(record))
        return 0
      }
      case 'show':
        deps.stdout(JSON.stringify(await find(deps, id), null, 2))
        return 0
      case 'reject': {
        const reason = values.reason?.trim()
        if (!reason) fail('reject needs --reason')
        const record = await find(deps, id)
        await deps.api.decide(record.id, { decision: 'reject', reason })
        deps.stdout(`${record.id} marked rejected`)
        return 0
      }
      case 'approve':
        return await approve(deps, id, values['dry-run'] === true, ensTransaction(values))
      default:
        fail(`unknown command ${command}\n${usage}`)
    }
  } catch (error) {
    deps.stderr(`Error: ${errorMessage(error)}`)
    return 1
  }
}

export type AdminApiOptions = { url: string; token: string; fetch?: typeof fetch }

async function answer(response: Response): Promise<unknown> {
  const body: unknown = await response.json().catch(() => null)
  if (!response.ok) {
    const code = isRecord(body) && typeof body.error === 'string' ? body.error : 'http_error'
    const detail = isRecord(body) && typeof body.detail === 'string' ? body.detail : ''
    throw new HttpError(response.status, code, `${response.status} ${code}: ${detail}`)
  }
  return body
}

export function adminApi(options: AdminApiOptions): AdminApi {
  const base = options.url.replace(/\/+$/, '')
  const fetchImpl = options.fetch ?? fetch
  const headers = { authorization: `Bearer ${options.token}` }
  return {
    async list() {
      const body = await answer(await fetchImpl(`${base}/admin/applications`, { headers }))
      if (!isRecord(body) || !Array.isArray(body.applications)) {
        throw new Error('the platform API answered without applications')
      }
      return body.applications as ApplicationRecord[]
    },
    async decide(id, decision) {
      return answer(
        await fetchImpl(`${base}/admin/applications/${id}/decision`, {
          method: 'POST',
          headers: { ...headers, 'content-type': 'application/json' },
          body: JSON.stringify(decision),
        }),
      )
    },
  }
}
