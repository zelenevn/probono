import { type Database, run } from './database.ts'
import type { NonceStore } from './signed-open.ts'

export class PostgresNonceStore implements NonceStore {
  readonly #database: Database
  readonly #windowSeconds: number

  constructor(database: Database, windowSeconds: number) {
    this.#database = database
    this.#windowSeconds = windowSeconds
  }

  async firstUse(nonce: string, now: number): Promise<boolean> {
    const claimed = await run(
      this.#database.pool,
      `INSERT INTO signed_open_nonces (nonce, used_at) VALUES ($1, $2)
        ON CONFLICT (nonce) DO UPDATE SET used_at = EXCLUDED.used_at
          WHERE signed_open_nonces.used_at <= EXCLUDED.used_at - $3
        RETURNING nonce`,
      [nonce, now, this.#windowSeconds],
    )
    await run(this.#database.pool, 'DELETE FROM signed_open_nonces WHERE used_at <= $1', [
      now - this.#windowSeconds,
    ])
    return claimed.length === 1
  }
}
