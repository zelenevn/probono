import { type Message, validateMessage } from '@probono/shared'
import { ToolsError } from './errors.ts'
import { hashscanUrl } from './paid-call.ts'

export type Posted = { txId: string; sequenceNumber: number }

export type PostMessage = (message: Message) => Promise<Posted>

export type SubmitTransfer = (signedBytes: Uint8Array) => Promise<void>

export type Published<M extends Message> = Posted & { message: M; hashscanUrl: string }

export function assertValidMessage(message: Message): void {
  const result = validateMessage(message)
  if (!result.ok) {
    throw new ToolsError('request_invalid', `${message.type} ${result.reason}: ${result.detail}`)
  }
}

export async function publish<M extends Message>(
  message: M,
  post: PostMessage,
): Promise<Published<M>> {
  assertValidMessage(message)
  let posted: Posted
  try {
    posted = await post(message)
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error)
    throw new ToolsError('post_failed', `posting ${message.type} failed: ${detail}`, {
      cause: error,
    })
  }
  return { ...posted, message, hashscanUrl: hashscanUrl(posted.txId) }
}
