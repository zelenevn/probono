import { JsonFile } from './files.ts'
import { HttpError } from './http.ts'

type NonceDocument = Record<string, number>

export class NonceBook {
  readonly #file: JsonFile<NonceDocument>

  constructor(path: string) {
    this.#file = new JsonFile<NonceDocument>(path, () => ({}))
  }

  async seen(nonce: string): Promise<boolean> {
    return Object.hasOwn(await this.#file.read(), nonce)
  }

  async refuseSeen(nonce: string): Promise<void> {
    if (await this.seen(nonce)) {
      throw new HttpError(409, 'nonce_reused', 'this nonce was accepted before')
    }
  }

  record(nonce: string, keepUntil: number, now: number): Promise<void> {
    return this.#file.update((document) => {
      const kept: NonceDocument = {}
      for (const [entry, until] of Object.entries(document)) if (until > now) kept[entry] = until
      kept[nonce] = keepUntil
      return { value: kept, result: undefined }
    })
  }
}
