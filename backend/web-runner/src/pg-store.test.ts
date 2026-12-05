import { randomBytes } from 'node:crypto'
import type { Sql } from 'postgres'
import { describe, expect, it } from 'vitest'
import { createKeyCipher } from './key-cipher.ts'
import { pgStore } from './pg-store.ts'

const URL_TEXT = 'postgres://web_runner:hunter2-secret@probono-db-hr40lv:5432/probono'

function fakeSql(state: { answering: boolean }): Sql {
  const query = () =>
    state.answering
      ? Promise.resolve([{ ok: 1 }])
      : Promise.reject(
          new Error(`connect ECONNREFUSED 10.0.0.5:5432 (${URL_TEXT}, password hunter2-secret)`),
        )
  return Object.assign(query, { options: { pass: 'hunter2-secret' } }) as unknown as Sql
}

describe('database health', () => {
  it('logs why the check failed once per change of state, without the URL or password', async () => {
    const state = { answering: true }
    const lines: string[] = []
    const store = pgStore(fakeSql(state), createKeyCipher(randomBytes(32)), {
      logError: (line) => lines.push(line),
      redact: [URL_TEXT],
    })
    expect(await store.healthy()).toBe(true)
    expect(lines).toEqual([])
    state.answering = false
    expect(await store.healthy()).toBe(false)
    expect(await store.healthy()).toBe(false)
    expect(lines).toHaveLength(1)
    expect(lines[0]).toContain('the database does not answer')
    expect(lines[0]).toContain('ECONNREFUSED 10.0.0.5:5432')
    expect(lines.join('\n')).not.toContain('hunter2-secret')
    expect(lines.join('\n')).not.toContain(URL_TEXT)
    state.answering = true
    expect(await store.healthy()).toBe(true)
    expect(await store.healthy()).toBe(true)
    expect(lines).toHaveLength(2)
    expect(lines[1]).toContain('the database answers again')
  })
})
