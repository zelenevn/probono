import type { KeyUpdateIntent, TransferIntent } from '../../shared/wallet/intents'
import type { AgentAccount } from './account'
import type { KeyMember } from './key'

/**
 * The owner's two commands from agents/tools ("Owner commands"), as wallet intents. Both are
 * paid and signed by the wallet alone: the agent account's 1-of-2 key accepts the owner's key.
 */

export type WithdrawPlan =
  | { ok: true; intent: TransferIntent; usdc: bigint; tinybars: bigint; note: string | null }
  | { ok: false; reason: string }

/**
 * Move all USDC and all HBAR from the agent account to the owner's, in one transfer. The wallet
 * pays the fee, so no HBAR has to stay behind for it. USDC is left out when the owner's account
 * is not associated with USDC, since the transfer would fail.
 */
export function withdrawPlan(
  agent: AgentAccount,
  owner: { accountId: string; usdcAssociated: boolean },
  usdcToken: { tokenId: string; decimals: number },
): WithdrawPlan {
  const usdc = agent.usdc ?? 0n
  const takeUsdc = usdc > 0n && owner.usdcAssociated
  const tinybars = agent.hbar
  if (!takeUsdc && tinybars <= 0n)
    return {
      ok: false,
      reason:
        usdc > 0n
          ? 'Your account is not associated with USDC, and the agent account holds no HBAR.'
          : 'The agent account holds no USDC and no HBAR.',
    }
  const intent: TransferIntent = {
    kind: 'transfer',
    from: agent.accountId,
    to: owner.accountId,
    memo: 'probono:owner-withdraw',
  }
  if (tinybars > 0n) intent.tinybars = tinybars.toString()
  if (takeUsdc)
    intent.token = {
      tokenId: usdcToken.tokenId,
      amount: usdc.toString(),
      symbol: 'USDC',
      decimals: usdcToken.decimals,
    }
  return {
    ok: true,
    intent,
    usdc: takeUsdc ? usdc : 0n,
    tinybars,
    note:
      usdc > 0n && !takeUsdc
        ? 'Your account is not associated with USDC, so the USDC stays on the agent account. Associate USDC in your wallet, then withdraw again.'
        : null,
  }
}

/** Set the agent account's key to the owner's key alone: the agent's key stops signing. */
export const revokeIntent = (agentAccount: string, owner: KeyMember): KeyUpdateIntent => ({
  kind: 'keyUpdate',
  accountId: agentAccount,
  publicKey: owner.hex,
  label: "Set the key to your key alone; the agent's key stops signing",
})
