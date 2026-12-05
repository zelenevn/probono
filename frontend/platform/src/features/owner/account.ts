import { z } from 'zod'
import { probono } from '../../integrations/probono'
import { mocksReady } from '../../mocks/ready'
import { mirrorGet } from '../grants/source'

/**
 * An agent account as the Mirror Node reports it: key and balances. Read by the donor page
 * (the agent's HBAR and USDC) and the owner page (key check, withdraw amounts).
 */

const mirrorKey = z.object({ _type: z.string(), key: z.string() }).nullish()
export type MirrorKey = z.infer<typeof mirrorKey>

const accountBody = z.object({
  account: z.string(),
  deleted: z.boolean().nullish(),
  key: mirrorKey,
  balance: z.object({
    balance: z.union([z.number().int(), z.string().regex(/^\d+$/)]),
    timestamp: z.string().nullish(),
  }),
})

const tokenRows = z.object({
  tokens: z.array(
    z.object({
      token_id: z.string(),
      balance: z.union([z.number().int(), z.string().regex(/^\d+$/)]),
    }),
  ),
})

export type AgentAccount = {
  accountId: string
  deleted: boolean
  key: MirrorKey
  /** Tinybars. */
  hbar: bigint
  /** USDC smallest units; null when the account is not associated with USDC. */
  usdc: bigint | null
  checkedAt: number
}

export class AccountNotFoundError extends Error {}

export const ACCOUNT_ID = /^0\.0\.[1-9][0-9]*$/

export async function readAgentAccount(
  accountId: string,
  signal?: AbortSignal,
  /** USDC's token ID: from GET /config when it loaded. */
  tokenId: string = probono.usdc.tokenId,
): Promise<AgentAccount> {
  // Sample accounts are answered by MSW (VITE_MOCKS=1): wait for it, as indexer reads do.
  await mocksReady
  const [info, tokens] = await Promise.all([
    mirrorGet(`/api/v1/accounts/${accountId}`, accountBody, signal),
    mirrorGet(`/api/v1/accounts/${accountId}/tokens?token.id=${tokenId}`, tokenRows, signal),
  ])
  if (!info) throw new AccountNotFoundError(`The Mirror Node has no account ${accountId}.`)
  const row = tokens?.tokens.find((t) => t.token_id === tokenId)
  return {
    accountId,
    deleted: info.deleted === true,
    key: info.key ?? null,
    hbar: BigInt(info.balance.balance),
    usdc: row ? BigInt(row.balance) : null,
    checkedAt: Date.now(),
  }
}
