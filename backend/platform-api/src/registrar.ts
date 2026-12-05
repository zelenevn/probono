import { spawn } from 'node:child_process'
import { resolve } from 'node:path'
import type { Admitted } from './admin-command.ts'

export const sharedPackageDir = resolve(import.meta.dirname, '..', '..', '..', 'packages', 'shared')

export function registrar(
  cwd: string = sharedPackageDir,
  echo: (chunk: string) => void = (chunk) => process.stdout.write(chunk),
): (args: string[]) => Promise<Admitted> {
  return (args) =>
    new Promise((done) => {
      const child = spawn('npm', ['run', '--silent', 'ens', '--', ...args], {
        cwd,
        env: process.env,
        stdio: ['ignore', 'pipe', 'pipe'],
      })
      let output = ''
      const collect = (chunk: Buffer) => {
        const text = chunk.toString('utf8')
        output += text
        echo(text)
      }
      child.stdout.on('data', collect)
      child.stderr.on('data', collect)
      child.on('error', (error) => done({ ok: false, output: `${output}${error.message}` }))
      child.on('close', (code) => done({ ok: code === 0, output }))
    })
}
