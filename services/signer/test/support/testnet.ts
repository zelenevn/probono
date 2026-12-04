import { writeFileSync } from 'node:fs'
import {
  AccountCreateTransaction,
  AccountId,
  type Client,
  Hbar,
  type PrivateKey,
  TokenId,
  TopicCreateTransaction,
  TransferTransaction,
} from '@hiero-ledger/sdk'
import { config } from '@probono/shared'

const WAIT_LIMIT_MS = 90_000
const POLL_INTERVAL_MS = 2_000

export async function waitFor<T>(
  read: () => Promise<T>,
  done: (value: T) => boolean,
  label: string,
  limitMs = WAIT_LIMIT_MS,
): Promise<T> {
  const deadline = Date.now() + limitMs
  let last: T | undefined
  while (Date.now() < deadline) {
    try {
      last = await read()
      if (done(last)) return last
    } catch {
      last = undefined
    }
    await new Promise((resolve) => setTimeout(resolve, POLL_INTERVAL_MS))
  }
  throw new Error(`timed out waiting for ${label}; last value ${JSON.stringify(last)}`)
}

export async function createScratchTopic(client: Client, label: string): Promise<string> {
  const response = await new TopicCreateTransaction()
    .setTopicMemo(`probono:signer-test:${label}:${Date.now()}`)
    .execute(client)
  const topicId = (await response.getReceipt(client)).topicId?.toString()
  if (!topicId) throw new Error('the topic creation receipt names no topic')
  if (topicId === config.topics.requests.id || topicId === config.topics.receipts.id) {
    throw new Error(`scratch topic ${topicId} is one of the configured topics`)
  }
  return topicId
}

export async function sendUsdc(
  client: Client,
  from: string,
  to: string,
  amount: bigint,
  signer?: PrivateKey,
): Promise<string> {
  const token = TokenId.fromString(config.usdc.tokenId)
  const transfer = new TransferTransaction()
    .addTokenTransfer(token, AccountId.fromString(from), -amount)
    .addTokenTransfer(token, AccountId.fromString(to), amount)
  const ready = signer ? await transfer.freezeWith(client).sign(signer) : transfer
  const response = await ready.execute(client)
  const receipt = await response.getReceipt(client)
  if (receipt.status.toString() !== 'SUCCESS') {
    throw new Error(`USDC transfer to ${to} ended with ${receipt.status.toString()}`)
  }
  return response.transactionId.toString()
}

export async function createAccount(
  client: Client,
  key: PrivateKey,
  hbar: number,
  memo: string,
): Promise<string> {
  const response = await new AccountCreateTransaction()
    .setKeyWithoutAlias(key.publicKey)
    .setInitialBalance(new Hbar(hbar))
    .setMaxAutomaticTokenAssociations(-1)
    .setAccountMemo(memo)
    .execute(client)
  const accountId = (await response.getReceipt(client)).accountId?.toString()
  if (!accountId) throw new Error('the account creation receipt names no account')
  return accountId
}

export function evidenceRecorder(path: string): (name: string, value: unknown) => void {
  const evidence: Record<string, unknown> = {}
  return (name, value) => {
    evidence[name] = value
    writeFileSync(path, `${JSON.stringify(evidence, null, 2)}\n`)
  }
}
