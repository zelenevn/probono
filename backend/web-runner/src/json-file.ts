import { chmod, mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'

const OWNER_ONLY_DIR = 0o700
const OWNER_ONLY_FILE = 0o600

export async function readJsonFile(path: string): Promise<unknown | undefined> {
  let text: string
  try {
    text = await readFile(path, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  }
  try {
    return JSON.parse(text)
  } catch {
    throw new Error(`${path} cannot be read: it is not JSON`)
  }
}

export async function writeJsonFile(path: string, value: unknown): Promise<void> {
  await mkdir(dirname(path), { recursive: true, mode: OWNER_ONLY_DIR })
  const partial = `${path}.${process.pid}.partial`
  await writeFile(partial, `${JSON.stringify(value, null, 2)}\n`, { mode: OWNER_ONLY_FILE })
  await chmod(partial, OWNER_ONLY_FILE)
  await rename(partial, path)
}
