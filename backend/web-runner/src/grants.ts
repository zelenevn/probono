import { config } from '@probono/shared'
import {
  type GrantState,
  type GrantView,
  type NameResolver,
  openGrant,
  type SignerClient,
} from '@probono/tools'
import { exactFields, HttpError } from './errors.ts'
import type { GrantIndex, GrantRecord } from './grant-index.ts'
import { oneAtATimePer } from './one-at-a-time.ts'
import { textField } from './quotes.ts'

export const MAX_OPEN_GRANTS_HERE = 3
const MAX_NAME_LENGTH = 255
const openStates: readonly GrantState[] = ['awaiting_request', 'open', 'active']
const labsSuffix = `.labs.${config.ens.parent}`

export type MirrorDeps = {
  fetch?: typeof fetch
  mirrorNodeUrl?: string
  sleep?: (ms: number) => Promise<void>
}

export type GrantDeskDeps = {
  index: GrantIndex
  signer: Pick<SignerClient, 'openGrant' | 'grant'>
  resolve: NameResolver
  keysDir: string
  policyKeyHex: string
  mirror?: MirrorDeps
  now?: () => number
}

export type OpenedHere = { grantId: string; accountId: string; transactionId: string }

export type SignerState = {
  state: GrantState
  budget: string | null
  accepted: string
  spent: string
  fundBy: number | null
  spendBy: number | null
}

export type ListedGrant = Omit<GrantRecord, 'labAccountId'> & { signer: SignerState }

export type GrantDesk = {
  open(accountId: string, body: unknown): Promise<OpenedHere>
  list(accountId: string): Promise<{ grants: ListedGrant[] }>
  ownGrant(accountId: string, grantId: string): GrantRecord
}

function signerState(view: GrantView): SignerState {
  return {
    state: view.state,
    budget: view.terms ? view.terms.budget.toString() : null,
    accepted: view.accepted.toString(),
    spent: view.spent.toString(),
    fundBy: view.terms?.fundBy ?? null,
    spendBy: view.terms?.spendBy ?? null,
  }
}

async function assertLabOf(labName: string, accountId: string, resolve: NameResolver) {
  if (!labName.endsWith(labsSuffix) || labName.length === labsSuffix.length) {
    throw new HttpError(
      400,
      'name_not_a_lab',
      `${labName} is not a name under labs.${config.ens.parent}`,
    )
  }
  const resolved = await resolve(labName, 'labs')
  if (!resolved) {
    throw new HttpError(404, 'name_unresolved', `${labName} does not resolve`)
  }
  if (resolved.account !== accountId) {
    throw new HttpError(
      403,
      'name_not_yours',
      `${labName} resolves to ${resolved.account}, not to the signed-in account ${accountId}`,
    )
  }
  if (resolved.status === 'delisted') {
    throw new HttpError(403, 'lab_delisted', `${labName} is delisted`)
  }
}

export function createGrantDesk(deps: GrantDeskDeps): GrantDesk {
  const now = deps.now ?? Date.now
  const perAccount = oneAtATimePer<OpenedHere>()

  async function openGrantsOf(accountId: string): Promise<number> {
    const views = await Promise.all(
      deps.index.forAccount(accountId).map((record) => deps.signer.grant(record.grantId)),
    )
    return views.filter((view) => openStates.includes(view.state)).length
  }

  async function openOne(accountId: string, labName: string): Promise<OpenedHere> {
    await assertLabOf(labName, accountId, deps.resolve)
    const open = await openGrantsOf(accountId)
    if (open >= MAX_OPEN_GRANTS_HERE) {
      throw new HttpError(
        409,
        'too_many_open_grants',
        `${accountId} has ${open} open grants here; the limit is ${MAX_OPEN_GRANTS_HERE}`,
      )
    }
    const opened = await openGrant({
      ...deps.mirror,
      signer: deps.signer,
      keysDir: deps.keysDir,
      labAccountId: accountId,
      policyKeyHex: deps.policyKeyHex,
    })
    const record: GrantRecord = {
      grantId: opened.grantId,
      accountId: opened.accountId,
      labAccountId: accountId,
      labName,
      transactionId: opened.transactionId,
      openedAt: new Date(now()).toISOString(),
    }
    await deps.index.add(record)
    return {
      grantId: opened.grantId,
      accountId: opened.accountId,
      transactionId: opened.transactionId,
    }
  }

  return {
    async open(accountId, body) {
      const labName = textField(exactFields(body, ['labName']), 'labName', MAX_NAME_LENGTH)
      return perAccount(accountId, () => openOne(accountId, labName))
    },
    async list(accountId) {
      const records = deps.index.forAccount(accountId)
      const views = await Promise.all(records.map((record) => deps.signer.grant(record.grantId)))
      return {
        grants: records.map((record, at) => {
          const { labAccountId: _owner, ...shown } = record
          const view = views[at] as GrantView
          return { ...shown, signer: signerState(view) }
        }),
      }
    },
    ownGrant(accountId, grantId) {
      const record = deps.index.find(grantId)
      if (!record) throw new HttpError(404, 'unknown_grant', `no grant ${grantId} was opened here`)
      if (record.labAccountId !== accountId) {
        throw new HttpError(403, 'not_your_grant', `${grantId} was opened by another account`)
      }
      return record
    },
  }
}
