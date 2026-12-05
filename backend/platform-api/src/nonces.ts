import { HttpError } from './http.ts'

export type SpentNonce = { nonce: string; keepUntil: number; now: number }

export type NonceBook = {
  seen(nonce: string): Promise<boolean>
}

export function nonceReused(): HttpError {
  return new HttpError(409, 'nonce_reused', 'this nonce was accepted before')
}
