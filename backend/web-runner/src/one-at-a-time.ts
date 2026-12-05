export function oneAtATime<A extends unknown[], R>(
  task: (...args: A) => Promise<R>,
): (...args: A) => Promise<R> {
  let tail: Promise<unknown> = Promise.resolve()
  return (...args) => {
    const run = tail.then(
      () => task(...args),
      () => task(...args),
    )
    tail = run.catch(() => undefined)
    return run
  }
}

export function oneAtATimePer(): <R>(key: string, task: () => Promise<R>) => Promise<R> {
  const tails = new Map<string, Promise<unknown>>()
  return <R>(key: string, task: () => Promise<R>): Promise<R> => {
    const previous = tails.get(key) ?? Promise.resolve()
    const run = previous.then(task, task)
    const settled = run.catch(() => undefined)
    tails.set(key, settled)
    void settled.then(() => {
      if (tails.get(key) === settled) tails.delete(key)
    })
    return run
  }
}
