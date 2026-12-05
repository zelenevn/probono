import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { proto } from '@hiero-ledger/proto'
import { PrivateKey } from '@hiero-ledger/sdk'
import type { GrantView, NameResolver, SignerClient } from '@probono/tools'

export const LAB_ACCOUNT = '0.0.5005'
export const OTHER_ACCOUNT = '0.0.6006'
export const LAB_NAME = 'amr-lab.labs.probono.eth'
export const policyKey = PrivateKey.generateED25519()
export const refundKey = PrivateKey.generateED25519()
export const POLICY_KEY_HEX = policyKey.publicKey.toStringRaw()

export async function scratchDir(): Promise<{ dir: string; remove: () => Promise<void> }> {
  const dir = await mkdtemp(join(tmpdir(), 'web-runner-'))
  return { dir, remove: () => rm(dir, { recursive: true, force: true }) }
}

export function grantMirrorKey(labKeyHex: string): { _type: string; key: string } {
  const encoded = proto.Key.encode({
    keyList: {
      keys: [
        { ed25519: policyKey.publicKey.toBytesRaw() },
        {
          thresholdKey: {
            threshold: 1,
            keys: {
              keys: [
                { ed25519: Buffer.from(labKeyHex, 'hex') },
                { ed25519: refundKey.publicKey.toBytesRaw() },
              ],
            },
          },
        },
      ],
    },
  }).finish()
  return { _type: 'ProtobufEncoded', key: Buffer.from(encoded).toString('hex') }
}

export type FakeSigner = SignerClient & {
  opened: { labGrantKey: string; labAccountId: string }[]
  views: Map<string, GrantView>
  accountKeys: Map<string, { _type: string; key: string }>
  labAccounts: Map<string, string>
  mirrorFetch: typeof fetch
  grants: {
    list(): Promise<{ grantId: string; account: string }[]>
    labAccountOf(grantId: string): Promise<string | null>
  }
}

export function grantView(grantId: string, overrides: Partial<GrantView> = {}): GrantView {
  return {
    grantId,
    account: '0.0.9001',
    state: 'awaiting_request',
    accepted: 0n,
    spent: 0n,
    terms: null,
    ...overrides,
  }
}

export function fakeSigner(): FakeSigner {
  const opened: FakeSigner['opened'] = []
  const views = new Map<string, GrantView>()
  const accountKeys = new Map<string, { _type: string; key: string }>()
  const labAccounts = new Map<string, string>()
  let next = 1
  const signer: FakeSigner = {
    opened,
    views,
    accountKeys,
    labAccounts,
    grants: {
      list: async () =>
        [...views.values()].map((view) => ({ grantId: view.grantId, account: view.account })),
      labAccountOf: async (grantId) => labAccounts.get(grantId) ?? null,
    },
    async openGrant(labGrantKey, labAccountId) {
      opened.push({ labGrantKey, labAccountId })
      const serial = next++
      const grantId = `grant-${serial.toString(16).padStart(16, '0')}`
      const accountId = `0.0.${9000 + serial}`
      accountKeys.set(accountId, grantMirrorKey(labGrantKey))
      labAccounts.set(grantId, labAccountId)
      views.set(grantId, grantView(grantId, { account: accountId }))
      return { grantId, accountId, transactionId: `0.0.2-1796388464-00000000${serial}` }
    },
    async grant(grantId) {
      const view = views.get(grantId)
      if (!view) throw new Error(`no grant ${grantId}`)
      return view
    },
    async policyKey() {
      return { type: 'ED25519', key: POLICY_KEY_HEX }
    },
    async requestPayment() {
      return { approved: false, reason: 'not_in_plan' }
    },
    mirrorFetch: async (input) => {
      const accountId = /\/accounts\/([0-9.]+)$/.exec(String(input))?.[1] ?? ''
      const key = accountKeys.get(accountId)
      if (!key)
        return Response.json({ _status: { messages: [{ message: 'Not found' }] } }, { status: 404 })
      return Response.json({ account: accountId, key })
    },
  }
  return signer
}

export function fakeNames(
  entries: Record<
    string,
    { account: string; status: 'active' | 'delisted' | 'unknown'; endpoint?: string }
  >,
): NameResolver {
  return async (name, namespace) => {
    if (!name.endsWith(`.${namespace}.probono.eth`)) return null
    return entries[name] ?? null
  }
}
