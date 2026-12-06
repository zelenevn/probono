import type { NameResolver } from '@probono/tools'
import { type AdminApi, type Admitted, runAdmin } from './admin-command.ts'
import type { ApplicationStore } from './application-store.ts'
import { errorMessage } from './http.ts'

// Demo only: approves every application as soon as it is saved, by running the
// same flow as `npm run admin -- approve <id>` in process. It needs
// ENS_ADMIN_PRIVATE_KEY in the platform API's environment.

export type AutoApproveDeps = {
  store: Pick<ApplicationStore, 'all' | 'decide'>
  resolveName: NameResolver
  admit: (args: string[]) => Promise<Admitted>
  sleep: (ms: number) => Promise<void>
  log: (line: string) => void
  now?: () => number
  waitTries?: number
  waitMs?: number
}

export type AutoApprover = {
  approve(id: string): Promise<void>
  sweep(): Promise<void>
}

export function autoApprover(deps: AutoApproveDeps): AutoApprover {
  const now = deps.now ?? Date.now
  const api: AdminApi = {
    list: () => deps.store.all(),
    decide: (id, decision) => deps.store.decide(id, decision, now()),
  }
  let queue: Promise<void> = Promise.resolve()

  const run = async (id: string): Promise<void> => {
    const lines: string[] = []
    const keep = (line: string) => lines.push(line)
    try {
      const code = await runAdmin(['approve', id], {
        api,
        resolveName: deps.resolveName,
        admit: deps.admit,
        sleep: deps.sleep,
        stdout: keep,
        stderr: keep,
        waitTries: deps.waitTries,
        waitMs: deps.waitMs,
      })
      const verdict = code === 0 ? `auto-approve ${id} done` : `auto-approve ${id} failed`
      deps.log([verdict, ...lines].join('\n  '))
    } catch (error) {
      deps.log(`auto-approve ${id} failed: ${errorMessage(error)}`)
    }
  }

  const approve = (id: string): Promise<void> => {
    queue = queue.then(() => run(id))
    return queue
  }

  return {
    approve,
    async sweep() {
      const open = (await deps.store.all()).filter(
        (record) => record.status === 'submitted' || record.status === 'approved',
      )
      await Promise.all(open.map((record) => approve(record.id)))
    },
  }
}
