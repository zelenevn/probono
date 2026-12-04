import { type Client, TopicId, TopicMessageSubmitTransaction } from '@hiero-ledger/sdk'
import type { Message } from './generated.ts'
import { entityIdPattern, toMirrorTxId } from './txid.ts'
import { encodeMessage } from './validate.ts'

export type PostResult = {
  txId: string
  sequenceNumber: number
}

export async function postMessage(
  client: Client,
  topicId: string,
  message: Message,
): Promise<PostResult> {
  if (!entityIdPattern.test(topicId)) throw new RangeError(`not a topic id: ${topicId}`)
  const bytes = encodeMessage(message)
  const response = await new TopicMessageSubmitTransaction()
    .setTopicId(TopicId.fromString(topicId))
    .setMessage(bytes)
    .setMaxChunks(1)
    .execute(client)
  const receipt = await response.getReceipt(client)
  if (!receipt.topicSequenceNumber) throw new Error('receipt carries no topic sequence number')
  return {
    txId: toMirrorTxId(response.transactionId.toString()),
    sequenceNumber: Number(receipt.topicSequenceNumber.toString()),
  }
}
