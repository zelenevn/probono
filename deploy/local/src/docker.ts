import { spawnSync } from 'node:child_process'
import { stackRoot } from './state.ts'

export type CommandResult = { status: number; stdout: string; stderr: string }

export function docker(args: readonly string[]): CommandResult {
  const result = spawnSync('docker', args, { cwd: stackRoot, encoding: 'utf8' })
  return {
    status: result.status ?? 1,
    stdout: result.stdout ?? '',
    stderr: result.error ? result.error.message : (result.stderr ?? ''),
  }
}

export function compose(args: readonly string[]): CommandResult {
  return docker(['compose', ...args])
}

export function volumeEntries(volume: string): number | null {
  if (docker(['volume', 'inspect', volume]).status !== 0) return null
  const listed = docker([
    'run',
    '--rm',
    '-v',
    `${volume}:/data:ro`,
    'busybox:1.37',
    'sh',
    '-c',
    'ls -A /data | wc -l',
  ])
  if (listed.status !== 0)
    throw new Error(`could not look into the volume ${volume}: ${listed.stderr.trim()}`)
  return Number(listed.stdout.trim())
}
