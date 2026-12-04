import { describe, expect, it } from 'vitest'
import { oneAtATime } from './serialized.ts'

function deferred() {
  let resolve: () => void = () => undefined
  const promise = new Promise<void>((done) => {
    resolve = done
  })
  return { promise, resolve }
}

describe('oneAtATime', () => {
  it('starts a call only after the previous one has settled', async () => {
    const events: string[] = []
    const gate = deferred()
    const run = oneAtATime(async (name: string) => {
      events.push(`start ${name}`)
      if (name === 'first') await gate.promise
      events.push(`end ${name}`)
      return name
    })
    const first = run('first')
    const second = run('second')
    await Promise.resolve()
    expect(events).toEqual(['start first'])
    gate.resolve()
    await expect(Promise.all([first, second])).resolves.toEqual(['first', 'second'])
    expect(events).toEqual(['start first', 'end first', 'start second', 'end second'])
  })

  it('passes a failure to its caller and still runs the next call', async () => {
    const run = oneAtATime(async (fail: boolean) => {
      if (fail) throw new Error('boom')
      return 'ok'
    })
    const failing = run(true)
    const next = run(false)
    await expect(failing).rejects.toThrow('boom')
    await expect(next).resolves.toBe('ok')
  })
})
