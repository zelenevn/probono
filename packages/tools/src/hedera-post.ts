import { Client } from '@hiero-ledger/sdk'
import { postMessage } from '@probono/shared/hedera'
import type { PayerAccount } from './account.ts'
import type { PostMessage } from './publish.ts'

export function hederaPoster(account: PayerAccount, topicId: string): PostMessage {
  return async (message) => {
    const client = Client.forTestnet().setOperator(account.accountId, account.privateKey)
    try {
      return await postMessage(client, topicId, message)
    } finally {
      client.close()
    }
  }
}
