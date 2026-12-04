import {
  Client,
  PrecheckStatusError,
  ReceiptStatusError,
  Status,
  Transaction,
} from '@hiero-ledger/sdk'
import { postMessage } from '@probono/shared/hedera'
import type { PayerAccount } from './account.ts'
import { ToolsError } from './errors.ts'
import type { SubmitTransfer } from './fund-grant.ts'
import type { PostMessage } from './publish.ts'

function operatorClient(account: PayerAccount): Client {
  return Client.forTestnet().setOperator(account.accountId, account.privateKey)
}

export function hederaPoster(account: PayerAccount, topicId: string): PostMessage {
  return async (message) => {
    const client = operatorClient(account)
    try {
      return await postMessage(client, topicId, message)
    } finally {
      client.close()
    }
  }
}

async function executeAndWait(bytes: Uint8Array, client: Client): Promise<void> {
  const response = await Transaction.fromBytes(bytes).execute(client)
  try {
    await response.getReceipt(client)
  } catch (error) {
    if (error instanceof ReceiptStatusError) return
    throw error
  }
}

export function hederaSubmitter(account: PayerAccount): SubmitTransfer {
  return async (bytes) => {
    const client = operatorClient(account)
    try {
      await executeAndWait(bytes, client)
    } catch (error) {
      if (error instanceof PrecheckStatusError && error.status !== Status.DuplicateTransaction) {
        throw new ToolsError(
          'funding_failed',
          `the network refused the transfer: ${error.status}`,
          {
            cause: error,
          },
        )
      }
      throw error
    } finally {
      client.close()
    }
  }
}
