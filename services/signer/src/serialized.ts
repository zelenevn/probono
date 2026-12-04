const whateverTheOutcome = (): void => undefined

export function oneAtATime<A, T>(task: (arg: A) => Promise<T>): (arg: A) => Promise<T> {
  let previous: Promise<void> = Promise.resolve()
  return (arg) => {
    const current = previous.then(() => task(arg))
    previous = current.then(whateverTheOutcome, whateverTheOutcome)
    return current
  }
}
