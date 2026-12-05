import type { PrivateKey } from '@hiero-ledger/sdk'
import { ToolsError } from '@probono/tools'
import {
  CALL_LEASE_MS,
  CALLS_PER_MINUTE,
  type CallGate,
  type CallLog,
  type KeptCall,
  MINUTE_MS,
} from '../../src/call-log.ts'
import type { AccountGrants, GrantIndex, GrantRecord, PendingGrant } from '../../src/grant-index.ts'
import { oneAtATimePer } from '../../src/one-at-a-time.ts'
import type { NonceBook } from '../../src/sessions.ts'

export type MemoryGrantIndex = GrantIndex & {
  grants: GrantRecord[]
  pending: PendingGrant[]
  keys: Map<string, PrivateKey>
  failNextWrite?: Error
}

export function memoryGrantIndex(): MemoryGrantIndex {
  const perAccount = oneAtATimePer()
  const index: MemoryGrantIndex = {
    grants: [],
    pending: [],
    keys: new Map(),
    forAccount(labAccountId, task) {
      const write = () => {
        const failure = index.failNextWrite
        index.failNextWrite = undefined
        if (failure) throw failure
      }
      const scoped: AccountGrants = {
        grants: async () => index.grants.filter((record) => record.labAccountId === labAccountId),
        pending: async () => index.pending.filter((entry) => entry.labAccountId === labAccountId),
        async addPending(entry, key) {
          write()
          index.keys.set(entry.publicKeyHex, key)
          index.pending.push({ ...entry })
        },
        async updatePending(publicKeyHex, changes) {
          write()
          index.pending = index.pending.map((entry) =>
            entry.publicKeyHex === publicKeyHex ? { ...entry, ...changes } : entry,
          )
        },
        async dropPending(publicKeyHex, key) {
          write()
          index.pending = index.pending.filter((entry) => entry.publicKeyHex !== publicKeyHex)
          if (key === 'drop') index.keys.delete(publicKeyHex)
        },
        async promote(publicKeyHex, record) {
          write()
          index.grants.push({ ...record })
          index.pending = index.pending.filter((entry) => entry.publicKeyHex !== publicKeyHex)
          grantKeys.set(record.grantId, publicKeyHex)
        },
        knownGrantIds: async () =>
          new Set([
            ...index.grants.map((record) => record.grantId),
            ...index.pending.flatMap((entry) => (entry.grantId ? [entry.grantId] : [])),
          ]),
      }
      return perAccount(labAccountId, () => task(scoped))
    },
    find: async (grantId) => index.grants.find((record) => record.grantId === grantId),
    async loadKey(grantId) {
      const record = index.grants.find((entry) => entry.grantId === grantId)
      const privateKey = index.keys.get(grantKeys.get(grantId) ?? '')
      if (!record || !privateKey) {
        throw new ToolsError('grant_unknown', `no key is stored for grant ${grantId}`)
      }
      return {
        grantId,
        accountId: record.accountId,
        labAccountId: record.labAccountId,
        privateKey,
      }
    },
  }
  const grantKeys = new Map<string, string>()
  return index
}

export function memoryCallLog(): CallLog & { calls: Map<string, KeptCall[]> } {
  const calls = new Map<string, KeptCall[]>()
  const started = new Set<string>()
  const at = (grantId: string) => calls.get(grantId) ?? []
  const mark = (grantId: string, callId: string) => `${grantId} ${callId}`
  return {
    calls,
    list: async (grantId) => [...at(grantId)],
    async start(grantId, call) {
      if (started.has(mark(grantId, call.callId))) {
        calls.set(
          grantId,
          at(grantId).map((entry) => (entry.callId === call.callId ? call : entry)),
        )
        return
      }
      if (at(grantId).some((entry) => entry.callId === call.callId)) {
        throw new Error(`call ${call.callId} is already kept`)
      }
      started.add(mark(grantId, call.callId))
      calls.set(grantId, [...at(grantId), call])
    },
    async signed(grantId, callId, transactionId) {
      if (!started.has(mark(grantId, callId))) return
      calls.set(
        grantId,
        at(grantId).map((entry) => (entry.callId === callId ? { ...entry, transactionId } : entry)),
      )
    },
    async forget(grantId, callId) {
      if (!started.delete(mark(grantId, callId))) return
      calls.set(
        grantId,
        at(grantId).filter((entry) => entry.callId !== callId),
      )
    },
    async append(grantId, call) {
      if (started.delete(mark(grantId, call.callId))) {
        calls.set(
          grantId,
          at(grantId).map((entry) => (entry.callId === call.callId ? call : entry)),
        )
        return
      }
      if (at(grantId).some((entry) => entry.callId === call.callId)) {
        throw new Error(`call ${call.callId} is already kept`)
      }
      calls.set(grantId, [...at(grantId), call])
    },
    async replace(grantId, callId, call) {
      calls.set(
        grantId,
        at(grantId).map((entry) => (entry.callId === callId ? call : entry)),
      )
    },
  }
}

export function memoryCallGate(): CallGate {
  const held = new Map<string, number>()
  const admitted = new Map<string, number[]>()
  return {
    async enter(grantId, at) {
      const until = held.get(grantId)
      if (until !== undefined && until > at) return { entered: false, reason: 'busy' }
      const recent = (admitted.get(grantId) ?? []).filter((time) => at - time < MINUTE_MS)
      if (recent.length >= CALLS_PER_MINUTE) {
        admitted.set(grantId, recent)
        return { entered: false, reason: 'too_many' }
      }
      admitted.set(grantId, [...recent, at])
      const lease = at + CALL_LEASE_MS
      held.set(grantId, lease)
      return {
        entered: true,
        async leave() {
          if (held.get(grantId) === lease) held.delete(grantId)
        },
      }
    },
  }
}

export function memoryNonces(): NonceBook {
  const used = new Map<string, number>()
  return {
    async isUsed(nonce, at) {
      const until = used.get(nonce)
      return until !== undefined && until > at
    },
    async use(nonce, expiresAt, at) {
      for (const [entry, until] of used) if (until <= at) used.delete(entry)
      if (used.has(nonce)) return false
      used.set(nonce, expiresAt)
      return true
    },
  }
}
