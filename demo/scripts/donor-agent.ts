import { join } from 'node:path'
import { Client, PrivateKey, TokenId, TransferTransaction } from '@hiero-ledger/sdk'
import { config, toMirrorTxId } from '@probono/shared'
import { formatHbar, formatUsdc, loadPayerAccount, loadTreasuryPolicy } from '@probono/tools'
import { recorded, settlePending } from './journal.ts'
import {
  demoRoot,
  donorDataDir,
  type Env,
  getJson,
  mandateFile,
  mirrorUrl,
  need,
  repoRoot,
  stateDir,
} from './stack.ts'

export const treasuryPolicyFile = join(demoRoot, 'treasury-policy.json')
export const donorAgentDir = join(stateDir, 'donor-agent')
export const donorTransfersFile = join(stateDir, 'donor-transfers.json')
export const runDonorScript = join(repoRoot, 'agents', 'grant-tools', 'src', 'run-donor.ts')
export const DONOR_SESSION_CALLS = 3
const HBAR_STEP = 10_000_000n

export type DonorRunSettings = {
  budget: bigint
  maxHbar: bigint
  maxTurns: number
  timeoutSeconds: number
  model: string
}

export function donorAgentEnv(env: Env, settings: DonorRunSettings): Env {
  return {
    HEDERA_NETWORK: 'testnet',
    AGENT_ROLE: 'donor',
    AGENT_DATA_DIR: donorAgentDir,
    AGENT_ACCOUNT_ID: need(env, 'DONOR_ACCOUNT_ID'),
    AGENT_ACCOUNT_KEY: need(env, 'DONOR_ACCOUNT_KEY'),
    AGENT_ENS_NAME: need(env, 'DONOR_NAME'),
    POLICY_SIGNER_URL: 'http://127.0.0.1:8081',
    PROBONO_POLICY_KEY: need(env, 'PROBONO_POLICY_KEY'),
    PROBONO_NAME_SOURCE: 'file',
    PROBONO_NAME_DIRECTORY: join(repoRoot, 'deploy', 'local', '.state', 'names.json'),
    REQUEST_FEED_TOPIC_ID: need(env, 'REQUEST_FEED_TOPIC_ID'),
    RECEIPT_LOG_TOPIC_ID: need(env, 'RECEIPT_LOG_TOPIC_ID'),
    PROBONO_DONOR_MANDATE: mandateFile,
    PROBONO_DONATIONS_PATH: join(donorDataDir, 'donations.json'),
    PROBONO_RECORDS_DIR: join(donorAgentDir, 'records'),
    PROBONO_TREASURY_POLICY: treasuryPolicyFile,
    PROBONO_SWAPS_PATH: join(donorAgentDir, 'swaps.json'),
    AGENT_SESSION_MAX_USDC: formatUsdc(settings.budget),
    AGENT_SESSION_MAX_HBAR: formatHbar(settings.maxHbar),
    AGENT_SESSION_MAX_CALLS: String(DONOR_SESSION_CALLS),
    AGENT_MAX_TURNS: String(settings.maxTurns),
    AGENT_RUN_TIMEOUT_SECONDS: String(settings.timeoutSeconds),
    AGENT_MODEL: settings.model,
  }
}

export function sessionHbarCeiling(hbarForBudget: bigint | null, maxSwap: bigint): bigint {
  if (hbarForBudget === null) return maxSwap
  const padded = (hbarForBudget * 3n) / 2n
  const rounded = ((padded + HBAR_STEP - 1n) / HBAR_STEP) * HBAR_STEP
  return rounded < maxSwap ? rounded : maxSwap
}

export async function maxSwapOfPolicy(): Promise<bigint> {
  return (await loadTreasuryPolicy(treasuryPolicyFile)).maxSwap
}

export async function accountHoldings(
  accountId: string,
): Promise<{ tinybar: bigint; usdc: bigint }> {
  const answer = await getJson<{
    balance: { balance: number; tokens: { token_id: string; balance: number }[] }
  }>(`${mirrorUrl}/api/v1/accounts/${accountId}`)
  const usdc = answer.balance.tokens.find((entry) => entry.token_id === config.usdc.tokenId)
  return { tinybar: BigInt(answer.balance.balance), usdc: BigInt(usdc?.balance ?? 0) }
}

export async function returnDonorUsdc(
  env: Env,
): Promise<{ transactionId: string; units: bigint } | null> {
  await settlePending(donorTransfersFile)
  const donorId = need(env, 'DONOR_ACCOUNT_ID')
  const operatorId = need(env, 'HEDERA_OPERATOR_ID')
  const { usdc } = await accountHoldings(donorId)
  if (usdc === 0n) return null
  const donor = await loadPayerAccount({
    AGENT_ACCOUNT_ID: donorId,
    AGENT_ACCOUNT_KEY: need(env, 'DONOR_ACCOUNT_KEY'),
  })
  const key = PrivateKey.fromStringDer(donor.privateKey.toStringDer())
  const client = Client.forTestnet().setOperator(donor.accountId, key)
  try {
    const token = TokenId.fromString(config.usdc.tokenId)
    const frozen = new TransferTransaction()
      .setTransactionMemo('probono demo: donor starts without USDC')
      .addTokenTransfer(token, donorId, -usdc)
      .addTokenTransfer(token, operatorId, usdc)
      .freezeWith(client)
    const sdkId = frozen.transactionId
    if (!sdkId) throw new Error('the frozen transfer has no transaction ID')
    const transactionId = toMirrorTxId(sdkId.toString())
    const { result } = await recorded(
      donorTransfersFile,
      {
        transactionId,
        purpose: 'return the donor’s USDC to the operator',
        from: donorId,
        to: operatorId,
        usdcUnits: usdc.toString(),
        tinybar: '0',
      },
      async () => {
        const response = await frozen.execute(client)
        await response.getReceipt(client)
      },
    )
    if (result !== 'SUCCESS') throw new Error(`returning the donor’s USDC ended ${result}`)
    return { transactionId, units: usdc }
  } finally {
    client.close()
  }
}
