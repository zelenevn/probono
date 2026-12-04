import { canonicalize } from './canonical.ts'
import { sha256Hex } from './hash.ts'
import { describeErrors, validateInferenceRequestShape } from './schemas.ts'

export type ChatMessage = { role: string; content: string }

export type InferenceRequest = {
  model: string
  template: string
  messages: ChatMessage[]
  seed: number
  temperature: 0
  maxTokens: number
}

export class InvalidRequestError extends Error {
  override name = 'InvalidRequestError'
}

export function canonicalRequest(request: unknown): string {
  if (!validateInferenceRequestShape(request)) {
    throw new InvalidRequestError(describeErrors(validateInferenceRequestShape))
  }
  return canonicalize(request)
}

export function reqHash(request: unknown): string {
  return sha256Hex(canonicalRequest(request))
}

export function resHash(output: string): string {
  return sha256Hex(output)
}
