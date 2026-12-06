import { existsSync } from 'node:fs'
import { chmod, mkdir, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { proto } from '@hiero-ledger/proto'
import {
  AccountCreateTransaction,
  AccountId,
  AccountUpdateTransaction,
  Client,
  Hbar,
  KeyList,
  PrecheckStatusError,
  PrivateKey,
  type PublicKey,
  TokenAssociateTransaction,
  TokenId,
  type Transaction,
  TransactionId,
  TransferTransaction,
} from '@hiero-ledger/sdk'
import { config, entityIdPattern, toMirrorTxId } from '@probono/shared'
import { type AccountSettings, loadAccountFrom, type PayerAccount } from './account.ts'
import { ToolsError } from './errors.ts'
import { readAccountKey, readUsdcBalance } from './grant-account.ts'
import { integerAmount, type MirrorOptions, mirrorGet, mirrorUrl } from './mirror.ts'
import { isRecord } from './patterns.ts'

export const OWNER_ID_ENV = 'OWNER_ACCOUNT_ID'
export const OWNER_KEY_ENV = 'OWNER_ACCOUNT_KEY'
export const AGENT_KEYS_DIR_ENV = 'PROBONO_AGENT_KEYS_DIR'
export const AGENT_ACCOUNT_MEMO = 'probono:agent'
export const OWNER_VALID_SECONDS = 120

const ownerSettings: AccountSettings = {
  idName: OWNER_ID_ENV,
  keyName: OWNER_KEY_ENV,
  reason: 'config_invalid',
}

type Env = Record<string, string | undefined>

export type Owner = PayerAccount

export type StepOutcome = 'done' | 'refused' | 'failed' | 'unknown' | 'not tried'

export type Step = {
  name: string
  outcome: StepOutcome
  transactionId?: string
  detail?: string
}

export class OwnerStepError extends Error {
  override name = 'OwnerStepError'
  readonly steps: Step[]

  constructor(message: string, steps: Step[]) {
    super(message)
    this.steps = steps
  }
}

export type Submitted = { status: string; accountId?: string }

export type SubmitSigned = (transaction: Transaction) => Promise<Submitted>

export type OwnerDeps = MirrorOptions & {
  submit?: SubmitSigned
  readHbar?: (accountId: string) => Promise<bigint>
}

export function loadOwner(env: Env, options: MirrorOptions = {}): Promise<Owner> {
  return loadAccountFrom(env, ownerSettings, options)
}

export function defaultAgentKeysDir(env: Env = {}): string {
  return env[AGENT_KEYS_DIR_ENV] || join(homedir(), '.probono', 'agent-keys')
}

function insideGitWorkTree(path: string): string | null {
  let current = resolve(path)
  for (;;) {
    if (existsSync(join(current, '.git'))) return current
    const parent = dirname(current)
    if (parent === current) return null
    current = parent
  }
}

async function submitToTestnet(transaction: Transaction): Promise<Submitted> {
  const client = Client.forTestnet()
  try {
    let response: Awaited<ReturnType<Transaction['execute']>>
    try {
      response = await transaction.execute(client)
    } catch (error) {
      if (error instanceof PrecheckStatusError) return { status: `precheck ${error.status}` }
      throw error
    }
    const receipt = await response.getReceiptQuery().setValidateStatus(false).execute(client)
    return { status: receipt.status.toString(), accountId: receipt.accountId?.toString() }
  } finally {
    client.close()
  }
}

export async function readHbarBalance(
  accountId: string,
  options: MirrorOptions = {},
): Promise<bigint> {
  const { status, ok, body } = await mirrorGet(
    mirrorUrl(`/api/v1/accounts/${accountId}`, options),
    options,
  )
  if (!ok)
    throw new ToolsError('mirror_error', `Mirror Node returned HTTP ${status} for ${accountId}`)
  const balance =
    isRecord(body) && isRecord(body.balance) ? integerAmount(body.balance.balance) : undefined
  if (balance === undefined || balance < 0n) {
    throw new ToolsError('mirror_error', `the Mirror Node shows no HBAR balance for ${accountId}`)
  }
  return balance
}

export async function signAsOwner<T extends Transaction>(transaction: T, owner: Owner): Promise<T> {
  const client = Client.forTestnet()
  try {
    const frozen = transaction
      .setTransactionId(TransactionId.generate(AccountId.fromString(owner.accountId)))
      .setTransactionValidDuration(OWNER_VALID_SECONDS)
      .freezeWith(client)
    return (await frozen.sign(owner.privateKey)) as T
  } finally {
    client.close()
  }
}

function transactionIdOf(transaction: Transaction): string {
  const id = transaction.transactionId
  if (!id) throw new ToolsError('unexpected_error', 'the transaction has no transaction ID')
  return toMirrorTxId(id.toString())
}

type StepResult = Step & { accountId?: string }

async function runStep(
  name: string,
  transaction: Transaction,
  owner: Owner,
  deps: OwnerDeps,
): Promise<StepResult> {
  const signed = await signAsOwner(transaction, owner)
  const transactionId = transactionIdOf(signed)
  try {
    const { status, accountId } = await (deps.submit ?? submitToTestnet)(signed)
    if (status === 'SUCCESS') return { name, outcome: 'done', transactionId, accountId }
    const outcome = status.startsWith('precheck ') ? 'refused' : 'failed'
    return { name, outcome, transactionId, detail: status }
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error)
    return { name, outcome: 'unknown', transactionId, detail }
  }
}

function failWith(message: string, steps: Step[], remaining: string[]): never {
  const notTried = remaining.map((name): Step => ({ name, outcome: 'not tried' }))
  throw new OwnerStepError(message, [...steps, ...notTried])
}

function stepFailure(step: Step): string {
  if (step.outcome === 'unknown') {
    return `${step.name}: no answer from the network, so it may or may not have happened; look up ${step.transactionId}`
  }
  return `${step.name} did not happen: ${step.detail}`
}

export function agentKeyList(agentKey: PublicKey, ownerKey: PublicKey): KeyList {
  return KeyList.of(agentKey, ownerKey).setThreshold(1)
}

export type CreateAgentInput = { hbar: bigint; usdc: boolean; keysDir: string }

export type CreatedAgent = {
  accountId: string
  keyFile: string
  agentPublicKey: string
  ownerPublicKey: string
  hbar: bigint
  steps: Step[]
}

export async function writeAgentKey(keysDir: string, key: PrivateKey): Promise<string> {
  const repository = insideGitWorkTree(keysDir)
  if (repository) {
    throw new ToolsError(
      'config_invalid',
      `the key folder ${resolve(keysDir)} is inside the git work tree ${repository}; choose a folder outside git`,
    )
  }
  await mkdir(keysDir, { recursive: true, mode: 0o700 })
  const path = join(resolve(keysDir), `agent-${key.publicKey.toStringRaw().slice(0, 16)}.key`)
  try {
    await writeFile(path, `${key.toStringDer()}\n`, { flag: 'wx', mode: 0o600 })
    await chmod(path, 0o600)
  } catch (error) {
    const code = isRecord(error) ? String(error.code) : 'unknown'
    throw new ToolsError(
      'key_store_failed',
      `could not write the agent's key file ${path} (${code})`,
    )
  }
  return path
}

export async function createAgentAccount(
  input: CreateAgentInput,
  owner: Owner,
  deps: OwnerDeps = {},
): Promise<CreatedAgent> {
  if (input.hbar < 0n)
    throw new ToolsError('request_invalid', 'the HBAR amount must not be negative')
  const agentKey = PrivateKey.generateED25519()
  const keyFile = await writeAgentKey(input.keysDir, agentKey)
  const steps: Step[] = [{ name: 'write key file', outcome: 'done', detail: keyFile }]
  const remaining = input.usdc ? ['associate USDC'] : []
  const ownerKey = owner.privateKey.publicKey
  const create = new AccountCreateTransaction()
    .setKeyWithoutAlias(agentKeyList(agentKey.publicKey, ownerKey))
    .setInitialBalance(Hbar.fromTinybars(input.hbar.toString()))
    .setAccountMemo(AGENT_ACCOUNT_MEMO)
  const created = await runStep('create account', create, owner, deps)
  steps.push(created)
  if (created.outcome !== 'done') {
    failWith(
      `${stepFailure(created)}; no HBAR left the owner's account except perhaps the fee`,
      steps,
      remaining,
    )
  }
  const { accountId } = created
  if (!accountId) {
    failWith(
      `the account was created by ${created.transactionId}, but the receipt names no account; look it up on HashScan`,
      steps,
      remaining,
    )
  }
  delete created.accountId
  created.detail = accountId
  if (input.usdc) {
    const associate = new TokenAssociateTransaction()
      .setAccountId(accountId)
      .setTokenIds([TokenId.fromString(config.usdc.tokenId)])
    const associated = await runStep('associate USDC', associate, owner, deps)
    steps.push(associated)
    if (associated.outcome !== 'done') {
      failWith(
        `account ${accountId} was created and funded, but ${stepFailure(associated)}`,
        steps,
        [],
      )
    }
  }
  return {
    accountId,
    keyFile,
    agentPublicKey: agentKey.publicKey.toStringRaw(),
    ownerPublicKey: ownerKey.toStringRaw(),
    hbar: input.hbar,
    steps,
  }
}

export type KeyMember = { type: 'ED25519' | 'ECDSA_SECP256K1'; hex: string }

export type AgentKeyCheck =
  | { ok: true; owner: KeyMember; other: KeyMember }
  | { ok: false; detail: string }

function hexOf(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString('hex')
}

function memberOf(key: proto.IKey): KeyMember | null {
  if (key.ed25519 && key.ed25519.length === 32) return { type: 'ED25519', hex: hexOf(key.ed25519) }
  if (key.ECDSASecp256k1 && key.ECDSASecp256k1.length === 33) {
    return { type: 'ECDSA_SECP256K1', hex: hexOf(key.ECDSASecp256k1) }
  }
  return null
}

export function simpleMirrorKey(mirrorKey: unknown): KeyMember | null {
  if (!isRecord(mirrorKey) || typeof mirrorKey.key !== 'string') return null
  const hex = mirrorKey.key.toLowerCase()
  if (mirrorKey._type === 'ED25519' && /^[0-9a-f]{64}$/.test(hex)) return { type: 'ED25519', hex }
  if (mirrorKey._type === 'ECDSA_SECP256K1' && /^[0-9a-f]{66}$/.test(hex)) {
    return { type: 'ECDSA_SECP256K1', hex }
  }
  return null
}

function decodeMirrorKey(mirrorKey: unknown): proto.Key | null {
  if (!isRecord(mirrorKey) || mirrorKey._type !== 'ProtobufEncoded') return null
  if (typeof mirrorKey.key !== 'string' || !/^(?:[0-9a-fA-F]{2})+$/.test(mirrorKey.key)) return null
  try {
    return proto.Key.decode(Buffer.from(mirrorKey.key, 'hex'))
  } catch {
    return null
  }
}

export function checkAgentKey(mirrorKey: unknown, ownerHex: string): AgentKeyCheck {
  const owner = ownerHex.toLowerCase()
  const simple = simpleMirrorKey(mirrorKey)
  if (simple) {
    return {
      ok: false,
      detail:
        simple.hex === owner
          ? "the key is the owner's key alone: the agent's key has been taken off"
          : "the key is a single key that is not the owner's",
    }
  }
  const decoded = decodeMirrorKey(mirrorKey)
  const threshold = decoded?.thresholdKey
  if (!threshold) return { ok: false, detail: 'the key is not a threshold key' }
  const keys = threshold.keys?.keys ?? []
  if (threshold.threshold !== 1 || keys.length !== 2) {
    return {
      ok: false,
      detail: `the key needs ${threshold.threshold ?? 0} of ${keys.length} keys, not 1 of 2`,
    }
  }
  const members = keys.map(memberOf)
  const [first, second] = members
  if (!first || !second) return { ok: false, detail: 'a member of the key is not a simple key' }
  const owned = members.filter((member) => member?.hex === owner)
  if (owned.length !== 1) {
    return {
      ok: false,
      detail:
        owned.length === 0
          ? "the owner's key is not one of the two keys"
          : "both keys are the owner's key",
    }
  }
  return first.hex === owner
    ? { ok: true, owner: first, other: second }
    : { ok: true, owner: second, other: first }
}

export async function ownerPublicKeyHex(env: Env, deps: MirrorOptions = {}): Promise<string> {
  const accountId = env[OWNER_ID_ENV]?.trim()
  if (!accountId)
    throw new ToolsError('config_invalid', `environment variable ${OWNER_ID_ENV} is not set`)
  if (!entityIdPattern.test(accountId)) {
    throw new ToolsError('config_invalid', `${OWNER_ID_ENV} ${accountId} is not an account id`)
  }
  const member = simpleMirrorKey(await readAccountKey(accountId, { ...deps, attempts: 1 }))
  if (!member) {
    throw new ToolsError(
      'config_invalid',
      `the owner's account ${accountId} does not have a single ED25519 or ECDSA key`,
    )
  }
  return member.hex
}

export async function checkAgentAccount(
  accountId: string,
  ownerHex: string,
  deps: MirrorOptions = {},
): Promise<AgentKeyCheck> {
  return checkAgentKey(await readAccountKey(accountId, deps), ownerHex)
}

export type Withdrawn = { usdc: bigint; hbar: bigint; steps: Step[] }

export async function withdrawAgentAccount(
  accountId: string,
  owner: Owner,
  deps: OwnerDeps = {},
): Promise<Withdrawn> {
  if (!entityIdPattern.test(accountId)) {
    throw new ToolsError('request_invalid', `${accountId} is not an account ID`)
  }
  const usdc = await readUsdcBalance(accountId, deps)
  const steps: Step[] = []
  const agent = AccountId.fromString(accountId)
  const ownerId = AccountId.fromString(owner.accountId)
  if (usdc > 0n) {
    const token = TokenId.fromString(config.usdc.tokenId)
    const transfer = new TransferTransaction()
      .addTokenTransfer(token, agent, -usdc)
      .addTokenTransfer(token, ownerId, usdc)
    const step = await runStep('withdraw USDC', transfer, owner, deps)
    step.detail = step.detail ?? `${usdc} units`
    steps.push(step)
    if (step.outcome !== 'done') {
      failWith(`${stepFailure(step)}; no HBAR was moved`, steps, ['withdraw HBAR'])
    }
  }
  const hbar = await (deps.readHbar ?? ((id) => readHbarBalance(id, deps)))(accountId)
  if (hbar > 0n) {
    const transfer = new TransferTransaction()
      .addHbarTransfer(agent, Hbar.fromTinybars((-hbar).toString()))
      .addHbarTransfer(ownerId, Hbar.fromTinybars(hbar.toString()))
    const step = await runStep('withdraw HBAR', transfer, owner, deps)
    step.detail = step.detail ?? `${hbar} tinybars`
    steps.push(step)
    if (step.outcome !== 'done') {
      const moved = usdc > 0n ? `the USDC moved (${steps[0]?.transactionId}), but ` : ''
      failWith(`${moved}${stepFailure(step)}`, steps, [])
    }
  }
  return { usdc, hbar, steps }
}

export type Revoked = { step: Step; ownerPublicKey: string }

export async function revokeAgentKey(
  accountId: string,
  owner: Owner,
  deps: OwnerDeps = {},
): Promise<Revoked> {
  if (!entityIdPattern.test(accountId)) {
    throw new ToolsError('request_invalid', `${accountId} is not an account ID`)
  }
  const ownerKey = owner.privateKey.publicKey
  const update = new AccountUpdateTransaction().setAccountId(accountId).setKey(ownerKey)
  const step = await runStep('set key to owner', update, owner, deps)
  if (step.outcome !== 'done') {
    failWith(`${stepFailure(step)}; the agent's key is still on the account`, [step], [])
  }
  return { step, ownerPublicKey: ownerKey.toStringRaw() }
}
