import { chmod, mkdir, readdir } from 'node:fs/promises'
import { join } from 'node:path'

const OWNER_ONLY_DIR = 0o700

async function reportUnsaved(dir: string, log: (line: string) => void): Promise<void> {
  const names = (await readdir(dir)).filter((name) => name.endsWith('.json')).sort()
  for (const name of names) {
    log(
      `a call record not saved in the database is kept at ${join(dir, name)}; rebuild its call from it`,
    )
  }
}

export async function openRecordsDir(dir: string, log: (line: string) => void): Promise<string> {
  await mkdir(dir, { recursive: true, mode: OWNER_ONLY_DIR })
  await chmod(dir, OWNER_ONLY_DIR)
  await reportUnsaved(dir, log)
  return dir
}

export async function closeRecordsDir(dir: string, log: (line: string) => void): Promise<void> {
  await reportUnsaved(dir, log)
}
