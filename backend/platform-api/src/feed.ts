import { MirrorNodeError, type TopicMessage, type TopicRead } from '@probono/shared'
import { UpstreamError } from './upstream.ts'

export type Feed = { messages(): Promise<TopicMessage[]> }

export function topicFeed(read: (fromSequence: number) => Promise<TopicRead>): Feed {
  const seen: TopicMessage[] = []
  let next = 1
  let pending: Promise<TopicMessage[]> | null = null
  const catchUp = async () => {
    try {
      const page = await read(next)
      seen.push(...page.messages)
      next = page.nextSequence
      return seen
    } catch (error) {
      if (error instanceof MirrorNodeError) {
        throw new UpstreamError('mirror_unavailable', error.message, { cause: error })
      }
      throw error
    } finally {
      pending = null
    }
  }
  return {
    messages() {
      pending ??= catchUp()
      return pending
    },
  }
}
