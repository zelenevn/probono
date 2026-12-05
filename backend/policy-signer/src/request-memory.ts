import { PaymentRequestError } from './payment-request.ts'

type Entry<T> = { body: string; answer: Promise<T>; keepUntil: number }

export class RequestMemory<T> {
  #entries = new Map<string, Entry<T>>()

  recall(key: string, body: string, now: number): Promise<T> | null {
    this.#forget(now)
    const entry = this.#entries.get(key)
    if (!entry) return null
    if (entry.body !== body) {
      throw new PaymentRequestError('request_id_reused', 'this requestId was used for another body')
    }
    return entry.answer
  }

  remember(
    key: string,
    body: string,
    answer: Promise<T>,
    keepUntil: number,
    keepLonger: (settled: T) => number,
  ): void {
    const entry: Entry<T> = { body, answer, keepUntil }
    this.#entries.set(key, entry)
    answer.then(
      (settled) => {
        entry.keepUntil = Math.max(entry.keepUntil, keepLonger(settled))
      },
      () => {
        if (this.#entries.get(key) === entry) this.#entries.delete(key)
      },
    )
  }

  #forget(now: number): void {
    for (const [key, entry] of this.#entries) if (now > entry.keepUntil) this.#entries.delete(key)
  }
}
