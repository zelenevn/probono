import { randomBytes } from 'node:crypto'
import { mkdir, open, readFile, rename, rm } from 'node:fs/promises'
import { dirname } from 'node:path'

export async function writeAtomically(path: string, data: Uint8Array | string): Promise<void> {
  await mkdir(dirname(path), { recursive: true })
  const temporary = `${path}.${randomBytes(6).toString('hex')}.tmp`
  const handle = await open(temporary, 'w', 0o600)
  try {
    await handle.writeFile(data)
    await handle.sync()
  } finally {
    await handle.close()
  }
  try {
    await rename(temporary, path)
  } catch (error) {
    await rm(temporary, { force: true })
    throw error
  }
}

export async function readIfPresent(path: string): Promise<Buffer | null> {
  try {
    return await readFile(path)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw error
  }
}

export class JsonFile<T> {
  readonly #path: string
  readonly #empty: () => T
  #value: T | null = null
  #queue: Promise<unknown> = Promise.resolve()

  constructor(path: string, empty: () => T) {
    this.#path = path
    this.#empty = empty
  }

  async #load(): Promise<T> {
    if (this.#value !== null) return this.#value
    const bytes = await readIfPresent(this.#path)
    this.#value = bytes === null ? this.#empty() : (JSON.parse(bytes.toString('utf8')) as T)
    return this.#value
  }

  read(): Promise<T> {
    return this.#serial(() => this.#load())
  }

  update<R>(change: (value: T) => { value: T; result: R } | Promise<{ value: T; result: R }>) {
    return this.#serial(async () => {
      const { value, result } = await change(structuredClone(await this.#load()))
      await writeAtomically(this.#path, `${JSON.stringify(value, null, 2)}\n`)
      this.#value = value
      return result
    })
  }

  #serial<R>(run: () => Promise<R>): Promise<R> {
    const next = this.#queue.then(run, run)
    this.#queue = next.catch(() => undefined)
    return next
  }
}
