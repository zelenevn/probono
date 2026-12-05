import { describe, expect, it, vi } from 'vitest'
import { agentIn } from './ens-names.ts'

vi.mock('@probono/shared/ens', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@probono/shared/ens')>()
  return {
    ...actual,
    parseAgentName: (name: string) => {
      if (name === 'bug.providers.probono.eth') throw new TypeError('a bug in the parser')
      return actual.parseAgentName(name)
    },
  }
})

describe('agentIn', () => {
  it('reads a name in the namespace asked for', () => {
    expect(agentIn('node-1.providers.probono.eth', 'providers')).toMatchObject({
      label: 'node-1',
      namespace: 'providers',
    })
  })

  it('answers null for a name ENS rejects', () => {
    expect(agentIn('not a name', 'providers')).toBeNull()
  })

  it('lets any other error through instead of reading it as a missing name', () => {
    expect(() => agentIn('bug.providers.probono.eth', 'providers')).toThrow(TypeError)
  })
})
