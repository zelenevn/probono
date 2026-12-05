import { unlink } from 'node:fs/promises'
import { config } from '@probono/shared'
import {
  assertGrantAccountKey,
  assignGrantKey,
  createGrantKey,
  type GrantState,
  type GrantView,
  loadGrantKey,
  type NameResolver,
  readAccountKey,
  SignerAnswerError,
  type SignerClient,
  ToolsError,
} from '@probono/tools'
import { errorMessage, exactFields, HttpError } from './errors.ts'
import type { GrantIndex, GrantRecord, PendingGrant } from './grant-index.ts'
import { oneAtATimePer } from './one-at-a-time.ts'
import { textField } from './quotes.ts'
import type { SignerGrants } from './signer-grants.ts'

export const MAX_OPEN_GRANTS_HERE = 3
const MAX_NAME_LENGTH = 255
const openStates: readonly GrantState[] = ['awaiting_request', 'open', 'active']
const labsSuffix = `.labs.${config.ens.parent}`
export const PENDING_GIVE_UP_MS = 10 * 60_000

export type MirrorDeps = {
  fetch?: typeof fetch
  mirrorNodeUrl?: string
  sleep?: (ms: number) => Promise<void>
}

export type GrantDeskDeps = {
  index: GrantIndex
  signer: Pick<SignerClient, 'openGrant' | 'grant'>
  signerGrants: SignerGrants
  resolve: NameResolver
  keysDir: string
  policyKeyHex: string
  mirror?: MirrorDeps
  now?: () => number
  logError?: (line: string) => void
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

export type ListedGrant = {
  grantId: string | null
  accountId: string | null
  labName: string
  transactionId: string | null
  openedAt: string
  status: 'open' | 'pending'
  signer: SignerState | null
}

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

function definitelyNotOpened(error: unknown): boolean {
  return error instanceof SignerAnswerError && error.status >= 400 && error.status < 500
}

async function removeQuietly(path: string): Promise<void> {
  try {
    await unlink(path)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
}

function pendingListed(entry: PendingGrant): ListedGrant {
  return {
    grantId: entry.grantId,
    accountId: entry.accountId,
    labName: entry.labName,
    transactionId: entry.transactionId,
    openedAt: entry.startedAt,
    status: 'pending',
    signer: null,
  }
}

export function createGrantDesk(deps: GrantDeskDeps): GrantDesk {
  const now = deps.now ?? Date.now
  const logError = deps.logError ?? ((line: string) => console.error(line))
  const perAccount = oneAtATimePer()

  async function openGrantsOf(accountId: string): Promise<number> {
    const views = await Promise.all(
      deps.index.forAccount(accountId).map((record) => deps.signer.grant(record.grantId)),
    )
    return views.filter((view) => openStates.includes(view.state)).length
  }

  async function fileKey(entry: PendingGrant, grantId: string, accountId: string): Promise<void> {
    try {
      await assignGrantKey(
        deps.keysDir,
        { path: entry.keyPath, publicKeyHex: entry.publicKeyHex },
        { grantId, accountId, labAccountId: entry.labAccountId },
      )
    } catch (error) {
      if (!(error instanceof ToolsError) || error.reason !== 'key_store_failed') throw error
      const filed = await loadGrantKey(deps.keysDir, grantId)
      if (filed.privateKey.publicKey.toStringRaw() !== entry.publicKeyHex) throw error
      await removeQuietly(entry.keyPath)
    }
  }

  async function complete(entry: PendingGrant): Promise<GrantRecord> {
    const { grantId, accountId } = entry
    if (!grantId || !accountId) throw new Error('a pending grant without an account')
    const mirrorKey = await readAccountKey(accountId, { ...deps.mirror })
    assertGrantAccountKey(mirrorKey, deps.policyKeyHex, entry.publicKeyHex)
    await fileKey(entry, grantId, accountId)
    const record: GrantRecord = {
      grantId,
      accountId,
      labAccountId: entry.labAccountId,
      labName: entry.labName,
      transactionId: entry.transactionId,
      openedAt: entry.startedAt,
    }
    await deps.index.promote(entry.publicKeyHex, record)
    return record
  }

  async function findOnSigner(accountId: string, waiting: PendingGrant[]): Promise<void> {
    const known = deps.index.knownGrantIds()
    const candidates = (await deps.signerGrants.list()).filter((grant) => !known.has(grant.grantId))
    for (const candidate of candidates) {
      if ((await deps.signerGrants.labAccountOf(candidate.grantId)) !== accountId) continue
      let labKey: string
      try {
        const mirrorKey = await readAccountKey(candidate.account, { ...deps.mirror, attempts: 1 })
        labKey = assertGrantAccountKey(mirrorKey, deps.policyKeyHex).lab.hex
      } catch (error) {
        logError(
          `grant ${candidate.grantId}: its account key could not be read: ${errorMessage(error)}`,
        )
        continue
      }
      const match = waiting.find((entry) => entry.publicKeyHex === labKey)
      if (!match) continue
      await deps.index.updatePending(match.publicKeyHex, {
        grantId: candidate.grantId,
        accountId: candidate.account,
      })
    }
    for (const entry of deps.index.pendingFor(accountId)) {
      if (entry.grantId || now() - Date.parse(entry.startedAt) < PENDING_GIVE_UP_MS) continue
      await deps.index.removePending(entry.publicKeyHex)
      logError(
        `a grant started for ${accountId} at ${entry.startedAt} is not at the signer after ${PENDING_GIVE_UP_MS / 60_000} minutes; its record is dropped, its key file stays at ${entry.keyPath}`,
      )
    }
  }

  async function settle(accountId: string): Promise<void> {
    const waiting = deps.index.pendingFor(accountId).filter((entry) => !entry.grantId)
    if (waiting.length > 0) {
      try {
        await findOnSigner(accountId, waiting)
      } catch (error) {
        logError(`pending grants of ${accountId} could not be settled: ${errorMessage(error)}`)
      }
    }
    for (const entry of deps.index.pendingFor(accountId)) {
      if (!entry.grantId) continue
      try {
        await complete(entry)
      } catch (error) {
        logError(`grant ${entry.grantId} is still pending: ${errorMessage(error)}`)
      }
    }
  }

  async function startPending(accountId: string, labName: string): Promise<PendingGrant> {
    const key = await createGrantKey(deps.keysDir)
    const entry: PendingGrant = {
      publicKeyHex: key.publicKeyHex,
      keyPath: key.path,
      labAccountId: accountId,
      labName,
      startedAt: new Date(now()).toISOString(),
      grantId: null,
      accountId: null,
      transactionId: null,
    }
    try {
      await deps.index.addPending(entry)
    } catch (error) {
      await removeQuietly(key.path)
      throw error
    }
    return entry
  }

  async function openOne(accountId: string, labName: string): Promise<OpenedHere> {
    await assertLabOf(labName, accountId, deps.resolve)
    await settle(accountId)
    const open = (await openGrantsOf(accountId)) + deps.index.pendingFor(accountId).length
    if (open >= MAX_OPEN_GRANTS_HERE) {
      throw new HttpError(
        409,
        'too_many_open_grants',
        `${accountId} has ${open} open or pending grants here; the limit is ${MAX_OPEN_GRANTS_HERE}`,
      )
    }
    const entry = await startPending(accountId, labName)
    let opened: Awaited<ReturnType<GrantDeskDeps['signer']['openGrant']>>
    try {
      opened = await deps.signer.openGrant(entry.publicKeyHex, accountId)
    } catch (error) {
      if (definitelyNotOpened(error)) {
        await deps.index.removePending(entry.publicKeyHex)
        await removeQuietly(entry.keyPath)
      } else {
        logError(
          `opening a grant for ${accountId} has an unknown outcome; it stays pending: ${errorMessage(error)}`,
        )
      }
      throw error
    }
    const known: PendingGrant = { ...entry, ...opened }
    try {
      await deps.index.updatePending(entry.publicKeyHex, opened)
      await complete(known)
    } catch (error) {
      logError(
        `grant ${opened.grantId}, account ${opened.accountId}, transaction ${opened.transactionId} was opened for ${accountId} but is still pending: ${errorMessage(error)}`,
      )
      throw error
    }
    return opened
  }

  return {
    async open(accountId, body) {
      const labName = textField(exactFields(body, ['labName']), 'labName', MAX_NAME_LENGTH)
      return perAccount(accountId, () => openOne(accountId, labName))
    },
    async list(accountId) {
      return perAccount(accountId, async () => {
        await settle(accountId)
        const records = deps.index.forAccount(accountId)
        const views = await Promise.all(records.map((record) => deps.signer.grant(record.grantId)))
        const open: ListedGrant[] = records.map((record, at) => ({
          grantId: record.grantId,
          accountId: record.accountId,
          labName: record.labName,
          transactionId: record.transactionId,
          openedAt: record.openedAt,
          status: 'open',
          signer: signerState(views[at] as GrantView),
        }))
        return { grants: [...open, ...deps.index.pendingFor(accountId).map(pendingListed)] }
      })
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
