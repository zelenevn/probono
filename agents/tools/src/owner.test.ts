import { mkdir, mkdtemp, readFile, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { proto } from '@hiero-ledger/proto'
import {
  AccountCreateTransaction,
  AccountUpdateTransaction,
  KeyList,
  PrivateKey,
  PublicKey,
  TokenAssociateTransaction,
  type Transaction,
  type TransferTransaction,
} from '@hiero-ledger/sdk'
import { config } from '@probono/shared'
import { describe, expect, it } from 'vitest'
import {
  checkAgentKey,
  createAgentAccount,
  OwnerStepError,
  revokeAgentKey,
  type Submitted,
  withdrawAgentAccount,
} from './owner.ts'

const ownerKey = PrivateKey.generateED25519()
const owner = { accountId: '0.0.5005', privateKey: ownerKey }
const ownerHex = ownerKey.publicKey.toStringRaw()
const AGENT = '0.0.7007'

function signersOf(transaction: Transaction): string[][] {
  const list = proto.TransactionList.decode(transaction.toBytes())
  return list.transactionList.map((entry) => {
    const signed = proto.SignedTransaction.decode(entry.signedTransactionBytes ?? new Uint8Array())
    return (signed.sigMap?.sigPair ?? []).map((pair) =>
      Buffer.from(pair.pubKeyPrefix ?? new Uint8Array()).toString('hex'),
    )
  })
}

function expectOwnerOnly(transaction: Transaction): void {
  const copies = signersOf(transaction)
  expect(copies.length).toBeGreaterThan(0)
  for (const signers of copies) expect(signers).toEqual([ownerHex])
  expect(transaction.transactionId?.accountId?.toString()).toBe(owner.accountId)
}

function fakeLedger(statuses: (string | Error)[], accountId = AGENT) {
  const sent: Transaction[] = []
  const submit = async (transaction: Transaction): Promise<Submitted> => {
    sent.push(transaction)
    const next = statuses.shift() ?? 'SUCCESS'
    if (next instanceof Error) throw next
    return {
      status: next,
      accountId: transaction instanceof AccountCreateTransaction ? accountId : undefined,
    }
  }
  return { sent, submit }
}

function usdcFetch(balance: bigint): typeof fetch {
  return async () =>
    new Response(
      JSON.stringify({ tokens: [{ token_id: config.usdc.tokenId, balance: Number(balance) }] }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    )
}

function protobufKey(key: proto.IKey) {
  return {
    _type: 'ProtobufEncoded',
    key: Buffer.from(proto.Key.encode(key).finish()).toString('hex'),
  }
}

function ed(hex: string): proto.IKey {
  return { ed25519: Buffer.from(hex, 'hex') }
}

const otherHex = PrivateKey.generateED25519().publicKey.toStringRaw()
const thirdHex = PrivateKey.generateED25519().publicKey.toStringRaw()

function threshold(value: number, members: string[]) {
  return protobufKey({ thresholdKey: { threshold: value, keys: { keys: members.map(ed) } } })
}

describe('checkAgentKey', () => {
  it('accepts 1 of 2 over the owner and one other key, in either order', () => {
    for (const members of [
      [otherHex, ownerHex],
      [ownerHex, otherHex],
    ]) {
      const check = checkAgentKey(threshold(1, members), ownerHex)
      expect(check).toEqual({
        ok: true,
        owner: { type: 'ED25519', hex: ownerHex },
        other: { type: 'ED25519', hex: otherHex },
      })
    }
  })

  it('accepts the key the SDK builds for a new agent account', () => {
    const list = KeyList.of(PublicKey.fromStringED25519(otherHex), ownerKey.publicKey).setThreshold(
      1,
    )
    const encoded = proto.Key.encode({
      thresholdKey: {
        threshold: list.threshold,
        keys: { keys: [...list].map((key) => ed((key as PublicKey).toStringRaw())) },
      },
    }).finish()
    const check = checkAgentKey(
      { _type: 'ProtobufEncoded', key: Buffer.from(encoded).toString('hex') },
      ownerHex,
    )
    expect(check.ok).toBe(true)
  })

  it.each([
    ['2 of 2', threshold(2, [otherHex, ownerHex]), 'needs 2 of 2'],
    ['1 of 3', threshold(1, [otherHex, ownerHex, thirdHex]), 'needs 1 of 3'],
    ['without the owner', threshold(1, [otherHex, thirdHex]), 'not one of the two'],
    ['the owner twice', threshold(1, [ownerHex, ownerHex]), "both keys are the owner's"],
    [
      'a key list (all of)',
      protobufKey({ keyList: { keys: [ed(otherHex), ed(ownerHex)] } }),
      'not a threshold key',
    ],
    ['the owner alone', { _type: 'ED25519', key: ownerHex }, "owner's key alone"],
    ['another single key', { _type: 'ED25519', key: otherHex }, "not the owner's"],
    ['garbage', { _type: 'ProtobufEncoded', key: 'zz' }, 'not a threshold key'],
  ])('refuses %s', (_name, mirrorKey, detail) => {
    const check = checkAgentKey(mirrorKey, ownerHex)
    expect(check.ok).toBe(false)
    if (!check.ok) expect(check.detail).toContain(detail)
  })
})

describe('createAgentAccount', () => {
  it('creates a 1-of-2 account paid and signed by the owner alone and keeps the key in a 0600 file', async () => {
    const keysDir = join(await mkdtemp(join(tmpdir(), 'owner-keys-')), 'keys')
    const ledger = fakeLedger(['SUCCESS', 'SUCCESS'])
    const created = await createAgentAccount({ hbar: 300_000_000n, usdc: true, keysDir }, owner, {
      submit: ledger.submit,
    })
    expect(created.accountId).toBe(AGENT)
    const [create, associate] = ledger.sent
    expect(create).toBeInstanceOf(AccountCreateTransaction)
    expect(associate).toBeInstanceOf(TokenAssociateTransaction)
    for (const transaction of ledger.sent) expectOwnerOnly(transaction)
    const accountCreate = create as AccountCreateTransaction
    expect(accountCreate.initialBalance?.toTinybars().toString()).toBe('300000000')
    const key = accountCreate.key as KeyList
    expect(key).toBeInstanceOf(KeyList)
    expect(key.threshold).toBe(1)
    const members = [...key].map((member) => (member as PublicKey).toStringRaw())
    expect(members).toEqual([created.agentPublicKey, ownerHex])
    const associateTx = associate as TokenAssociateTransaction
    expect(associateTx.accountId?.toString()).toBe(AGENT)
    expect((associateTx.tokenIds ?? []).map(String)).toEqual([config.usdc.tokenId])
    const file = await stat(created.keyFile)
    expect(file.mode & 0o777).toBe(0o600)
    const stored = PrivateKey.fromStringDer((await readFile(created.keyFile, 'utf8')).trim())
    expect(stored.publicKey.toStringRaw()).toBe(created.agentPublicKey)
  })

  it('skips the association when USDC is not asked for', async () => {
    const keysDir = await mkdtemp(join(tmpdir(), 'owner-keys-'))
    const ledger = fakeLedger(['SUCCESS'])
    await createAgentAccount({ hbar: 0n, usdc: false, keysDir }, owner, { submit: ledger.submit })
    expect(ledger.sent).toHaveLength(1)
  })

  it('refuses a key folder inside a git work tree before anything is sent', async () => {
    const repo = await mkdtemp(join(tmpdir(), 'owner-repo-'))
    await mkdir(join(repo, '.git'))
    const ledger = fakeLedger([])
    await expect(
      createAgentAccount({ hbar: 1n, usdc: false, keysDir: join(repo, 'keys') }, owner, {
        submit: ledger.submit,
      }),
    ).rejects.toThrow(/inside the git work tree/)
    expect(ledger.sent).toHaveLength(0)
  })

  it('says the account exists and the association did not happen when the association fails', async () => {
    const keysDir = await mkdtemp(join(tmpdir(), 'owner-keys-'))
    const ledger = fakeLedger(['SUCCESS', 'INSUFFICIENT_PAYER_BALANCE'])
    const error = await createAgentAccount({ hbar: 1n, usdc: true, keysDir }, owner, {
      submit: ledger.submit,
    }).catch((caught: unknown) => caught)
    expect(error).toBeInstanceOf(OwnerStepError)
    const steps = (error as OwnerStepError).steps
    expect(steps.map((step) => [step.name, step.outcome])).toEqual([
      ['write key file', 'done'],
      ['create account', 'done'],
      ['associate USDC', 'failed'],
    ])
    expect(steps[1]?.transactionId).toMatch(/^0\.0\.5005-\d+-\d{9}$/)
    expect(steps[2]?.transactionId).toMatch(/^0\.0\.5005-\d+-\d{9}$/)
    expect((error as Error).message).toContain(`account ${AGENT} was created and funded`)
  })

  it('says nothing moved when the network refuses the creation', async () => {
    const keysDir = await mkdtemp(join(tmpdir(), 'owner-keys-'))
    const ledger = fakeLedger(['precheck INSUFFICIENT_PAYER_BALANCE'])
    const error = (await createAgentAccount({ hbar: 1n, usdc: true, keysDir }, owner, {
      submit: ledger.submit,
    }).catch((caught: unknown) => caught)) as OwnerStepError
    expect(error.steps.map((step) => [step.name, step.outcome])).toEqual([
      ['write key file', 'done'],
      ['create account', 'refused'],
      ['associate USDC', 'not tried'],
    ])
    expect(error.message).toContain('no HBAR left')
  })
})

describe('withdrawAgentAccount', () => {
  it('moves all USDC, then all HBAR, to the owner, signed and paid by the owner alone', async () => {
    const ledger = fakeLedger(['SUCCESS', 'SUCCESS'])
    const withdrawn = await withdrawAgentAccount(AGENT, owner, {
      submit: ledger.submit,
      fetch: usdcFetch(6_000n),
      readHbar: async () => 250_000_000n,
    })
    expect(withdrawn.usdc).toBe(6_000n)
    expect(withdrawn.hbar).toBe(250_000_000n)
    expect(withdrawn.steps.map((step) => [step.name, step.outcome])).toEqual([
      ['withdraw USDC', 'done'],
      ['withdraw HBAR', 'done'],
    ])
    for (const transaction of ledger.sent) expectOwnerOnly(transaction)
    const [usdc, hbar] = ledger.sent as TransferTransaction[]
    const tokenMoves = usdc?.tokenTransfers.get(config.usdc.tokenId)
    expect(tokenMoves?.get(AGENT)?.toString()).toBe('-6000')
    expect(tokenMoves?.get(owner.accountId)?.toString()).toBe('6000')
    expect(hbar?.hbarTransfers.get(AGENT)?.toTinybars().toString()).toBe('-250000000')
    expect(hbar?.hbarTransfers.get(owner.accountId)?.toTinybars().toString()).toBe('250000000')
  })

  it('does not move HBAR when the USDC withdrawal fails, and says so', async () => {
    const ledger = fakeLedger(['INSUFFICIENT_TOKEN_BALANCE'])
    const error = (await withdrawAgentAccount(AGENT, owner, {
      submit: ledger.submit,
      fetch: usdcFetch(6_000n),
      readHbar: async () => 1n,
    }).catch((caught: unknown) => caught)) as OwnerStepError
    expect(error.steps.map((step) => [step.name, step.outcome])).toEqual([
      ['withdraw USDC', 'failed'],
      ['withdraw HBAR', 'not tried'],
    ])
    expect(ledger.sent).toHaveLength(1)
    expect(error.message).toContain('no HBAR was moved')
  })

  it('names the USDC transaction when the HBAR withdrawal has no answer', async () => {
    const ledger = fakeLedger(['SUCCESS', new Error('timed out')])
    const error = (await withdrawAgentAccount(AGENT, owner, {
      submit: ledger.submit,
      fetch: usdcFetch(1n),
      readHbar: async () => 1n,
    }).catch((caught: unknown) => caught)) as OwnerStepError
    const [usdc, hbar] = error.steps
    expect(usdc?.outcome).toBe('done')
    expect(hbar?.outcome).toBe('unknown')
    expect(error.message).toContain(`the USDC moved (${usdc?.transactionId})`)
    expect(error.message).toContain(`look up ${hbar?.transactionId}`)
  })

  it('reads the HBAR balance from the Mirror Node account', async () => {
    const ledger = fakeLedger(['SUCCESS'])
    const fetch = async (url: string | URL | Request) => {
      const path = new URL(String(url)).pathname
      const body = path.endsWith('/tokens')
        ? { tokens: [] }
        : { account: AGENT, balance: { balance: 123_456, tokens: [] } }
      return new Response(JSON.stringify(body), { status: 200 })
    }
    const withdrawn = await withdrawAgentAccount(AGENT, owner, { submit: ledger.submit, fetch })
    expect(withdrawn).toMatchObject({ usdc: 0n, hbar: 123_456n })
    expect(ledger.sent).toHaveLength(1)
  })

  it('sends nothing when the account is empty', async () => {
    const ledger = fakeLedger([])
    const withdrawn = await withdrawAgentAccount(AGENT, owner, {
      submit: ledger.submit,
      fetch: usdcFetch(0n),
      readHbar: async () => 0n,
    })
    expect(withdrawn.steps).toEqual([])
    expect(ledger.sent).toHaveLength(0)
  })
})

describe('revokeAgentKey', () => {
  it("sets the account's key to the owner's key alone, signed by the owner alone", async () => {
    const ledger = fakeLedger(['SUCCESS'])
    const revoked = await revokeAgentKey(AGENT, owner, { submit: ledger.submit })
    expect(revoked.step.outcome).toBe('done')
    const [update] = ledger.sent as AccountUpdateTransaction[]
    expect(update).toBeInstanceOf(AccountUpdateTransaction)
    expect(update?.accountId?.toString()).toBe(AGENT)
    expect((update as AccountUpdateTransaction).key?.toString()).toBe(ownerKey.publicKey.toString())
    expectOwnerOnly(update as Transaction)
  })

  it('says the agent key is still on the account when the update fails', async () => {
    const ledger = fakeLedger(['INVALID_SIGNATURE'])
    await expect(revokeAgentKey(AGENT, owner, { submit: ledger.submit })).rejects.toThrow(
      /still on the account/,
    )
  })
})
