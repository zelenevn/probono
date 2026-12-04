import { AccountCreateTransaction, Client, Hbar } from '@hiero-ledger/sdk'
import { type GrantClosed, toMirrorTxId } from '@probono/shared'
import { postMessage } from '@probono/shared/hedera'
import type { AccountCreation, CreatedGrantAccount } from './open-grant.ts'
import type { Settings } from './settings.ts'

export function testnetClient(
  settings: Pick<Settings, 'operatorAccountId' | 'operatorKey'>,
): Client {
  return Client.forTestnet().setOperator(settings.operatorAccountId, settings.operatorKey)
}

export function hederaAccountCreator(client: Client) {
  return async (creation: AccountCreation): Promise<CreatedGrantAccount> => {
    const response = await new AccountCreateTransaction()
      .setKeyWithoutAlias(creation.key)
      .setInitialBalance(new Hbar(0))
      .setMaxAutomaticTokenAssociations(1)
      .setAccountMemo(creation.accountMemo)
      .setTransactionMemo(creation.transactionMemo)
      .execute(client)
    const receipt = await response.getReceipt(client)
    if (!receipt.accountId) throw new Error('the account creation receipt names no account')
    return {
      accountId: receipt.accountId.toString(),
      transactionId: toMirrorTxId(response.transactionId.toString()),
    }
  }
}

export function closedPoster(client: Client, requestTopicId: string) {
  return async (message: GrantClosed): Promise<void> => {
    await postMessage(client, requestTopicId, message)
  }
}
