import { describe, expect, it } from 'vitest'
import { oneAtATime, oneAtATimePerKey, oneAtATimeWithin } from './serialized.ts'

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

describe('oneAtATimePerKey', () => {
  it('runs tasks for one key one at a time', async () => {
    const events: string[] = []
    const gate = deferred()
    const lock = oneAtATimePerKey()
    const first = lock('grant-a', async () => {
      events.push('start first')
      await gate.promise
      events.push('end first')
    })
    const second = lock('grant-a', async () => {
      events.push('start second')
    })
    await Promise.resolve()
    expect(events).toEqual(['start first'])
    gate.resolve()
    await Promise.all([first, second])
    expect(events).toEqual(['start first', 'end first', 'start second'])
  })

  it('does not make different keys wait for each other', async () => {
    const gate = deferred()
    const lock = oneAtATimePerKey()
    const blocked = lock('grant-a', () => gate.promise.then(() => 'a'))
    await expect(lock('grant-b', async () => 'b')).resolves.toBe('b')
    gate.resolve()
    await expect(blocked).resolves.toBe('a')
  })

  it('passes a failure to its caller and still runs the next task for the key', async () => {
    const lock = oneAtATimePerKey()
    const failing = lock('grant-a', async () => {
      throw new Error('boom')
    })
    const next = lock('grant-a', async () => 'ok')
    await expect(failing).rejects.toThrow('boom')
    await expect(next).resolves.toBe('ok')
  })
})

describe('oneAtATimeWithin', () => {
  it('refuses a call that waits too long, never runs it, and still runs later calls', async () => {
    const started: string[] = []
    const gate = deferred()
    const run = oneAtATimeWithin(
      async (name: string) => {
        started.push(name)
        if (name === 'stuck') await gate.promise
        return name
      },
      30,
      () => new Error('waited too long'),
    )
    const stuck = run('stuck')
    const waiting = run('waiting')
    await expect(waiting).rejects.toThrow('waited too long')
    gate.resolve()
    await expect(stuck).resolves.toBe('stuck')
    await expect(run('later')).resolves.toBe('later')
    expect(started).toEqual(['stuck', 'later'])
  })

  it('runs calls in order when none waits too long', async () => {
    const run = oneAtATimeWithin(
      async (name: string) => name,
      1_000,
      () => new Error('late'),
    )
    await expect(Promise.all([run('a'), run('b')])).resolves.toEqual(['a', 'b'])
  })
})
