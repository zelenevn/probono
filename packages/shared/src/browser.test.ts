import { join } from 'node:path'
import { rolldown } from 'rolldown'
import { describe, expect, it } from 'vitest'
import { packageRoot } from '../test/support/fixtures.ts'

async function bundle(entry: string) {
  const build = await rolldown({
    input: join(packageRoot, 'src', entry),
    platform: 'browser',
    logLevel: 'silent',
  })
  const { output } = await build.generate({ format: 'esm' })
  await build.close()
  return {
    modules: output.flatMap((chunk) => ('moduleIds' in chunk ? chunk.moduleIds : [])),
    code: output.map((chunk) => ('code' in chunk ? chunk.code : '')).join('\n'),
  }
}

describe('browser entry', () => {
  it('bundles config without Ajv or new Function', async () => {
    const { modules, code } = await bundle('browser.ts')
    expect(modules.filter((id) => id.includes('/node_modules/'))).toEqual([])
    expect(code).not.toContain('new Function')
    expect(code).toContain('0.0.11726411')
  })

  it.each(['browser.ts', 'index.ts'])('keeps viem out of %s', async (entry) => {
    const { modules } = await bundle(entry)
    expect(modules.filter((id) => id.includes('/node_modules/viem/'))).toEqual([])
    expect(modules.filter((id) => id.endsWith('/src/ens.ts'))).toEqual([])
  })

  it('exports the config and nothing that needs Ajv', async () => {
    const entry = await import('./browser.ts')
    expect(Object.keys(entry).sort()).toEqual(['config'])
    expect(entry.config.topics.requests.id).toBe('0.0.11726411')
  })
}, 30_000)
