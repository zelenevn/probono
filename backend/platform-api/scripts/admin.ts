import { setTimeout as sleep } from 'node:timers/promises'
import { nameResolverFrom } from '@probono/tools'
import { adminApi, runAdmin } from '../src/admin-command.ts'
import { registrar } from '../src/registrar.ts'

const DEFAULT_API_URL = 'http://localhost:8087'

const token = process.env.PLATFORM_ADMIN_TOKEN?.trim() ?? ''
if (token.length === 0) {
  console.error('Error: PLATFORM_ADMIN_TOKEN is not set')
  process.exitCode = 1
} else {
  process.exitCode = await runAdmin(process.argv.slice(2), {
    api: adminApi({ url: process.env.PROBONO_PLATFORM_API_URL?.trim() || DEFAULT_API_URL, token }),
    resolveName: nameResolverFrom(process.env),
    admit: registrar(),
    sleep: (ms) => sleep(ms),
    stdout: (line) => console.log(line),
    stderr: (line) => console.error(line),
  })
}
