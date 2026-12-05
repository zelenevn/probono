export class WaitTimeout extends Error {
  override name = 'WaitTimeout'
}

export type Semaphore = {
  acquire(deadline: number): Promise<() => void>
  idle(): boolean
}

type Waiter = { grant: (release: () => void) => void; timer: NodeJS.Timeout }

export function semaphore(size: number): Semaphore {
  let active = 0
  const queue: Waiter[] = []
  function releaser(): () => void {
    let done = false
    return () => {
      if (done) return
      done = true
      const next = queue.shift()
      if (next) {
        clearTimeout(next.timer)
        next.grant(releaser())
        return
      }
      active -= 1
    }
  }
  return {
    idle: () => active === 0 && queue.length === 0,
    acquire(deadline) {
      if (active < size) {
        active += 1
        return Promise.resolve(releaser())
      }
      return new Promise((resolve, reject) => {
        const waiter: Waiter = {
          grant: resolve,
          timer: setTimeout(
            () => {
              const at = queue.indexOf(waiter)
              if (at >= 0) queue.splice(at, 1)
              reject(new WaitTimeout('waited too long'))
            },
            Math.max(0, deadline - Date.now()),
          ),
        }
        queue.push(waiter)
      })
    },
  }
}

export function keyedMutex(): { acquire(key: string, deadline: number): Promise<() => void> } {
  const locks = new Map<string, Semaphore>()
  return {
    async acquire(key, deadline) {
      let lock = locks.get(key)
      if (!lock) {
        lock = semaphore(1)
        locks.set(key, lock)
      }
      const owned = lock
      let release: () => void
      try {
        release = await owned.acquire(deadline)
      } catch (error) {
        if (owned.idle() && locks.get(key) === owned) locks.delete(key)
        throw error
      }
      return () => {
        release()
        if (owned.idle() && locks.get(key) === owned) locks.delete(key)
      }
    },
  }
}
