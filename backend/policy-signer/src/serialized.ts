const whateverTheOutcome = (): void => undefined

export function oneAtATime<A, T>(task: (arg: A) => Promise<T>): (arg: A) => Promise<T> {
  let previous: Promise<void> = Promise.resolve()
  return (arg) => {
    const current = previous.then(() => task(arg))
    previous = current.then(whateverTheOutcome, whateverTheOutcome)
    return current
  }
}

export type PerKeyTurn = <T>(key: string, task: () => Promise<T>) => Promise<T>

export function oneAtATimePerKey(): PerKeyTurn {
  const tails = new Map<string, Promise<void>>()
  return (key, task) => {
    const current = (tails.get(key) ?? Promise.resolve()).then(task)
    const tail = current.then(whateverTheOutcome, whateverTheOutcome)
    tails.set(key, tail)
    tail.then(() => {
      if (tails.get(key) === tail) tails.delete(key)
    })
    return current
  }
}
