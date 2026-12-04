import { ToolsError } from './errors.ts'

export type Completion = {
  answer: string
  usage: { promptTokens: number; completionTokens: number }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function tokenCount(value: unknown, name: string): number {
  if (!Number.isSafeInteger(value) || (value as number) < 0) {
    throw new ToolsError('provider_error', `usage.${name} is not a token count`)
  }
  return value as number
}

export function parseCompletion(text: string): Completion {
  let body: unknown
  try {
    body = JSON.parse(text)
  } catch (error) {
    throw new ToolsError('provider_error', 'answer is not JSON', { cause: error })
  }
  if (!isRecord(body) || !Array.isArray(body.choices)) {
    throw new ToolsError('provider_error', 'answer is not a chat completion')
  }
  const [first] = body.choices
  const message = isRecord(first) ? first.message : undefined
  const content = isRecord(message) ? message.content : undefined
  if (typeof content !== 'string') {
    throw new ToolsError('provider_error', 'choices[0].message.content is not a string')
  }
  const usage = isRecord(body.usage) ? body.usage : {}
  return {
    answer: content,
    usage: {
      promptTokens: tokenCount(usage.prompt_tokens, 'prompt_tokens'),
      completionTokens: tokenCount(usage.completion_tokens, 'completion_tokens'),
    },
  }
}
