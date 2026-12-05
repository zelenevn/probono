import { describe, expect, it } from 'vitest'
import { createEnsReader, providerResolver } from '../../src/ens.ts'

// Live Sepolia read through the Universal Resolver. Needs no key; SEPOLIA_RPC_URL is optional.
const reader = createEnsReader({ rpcUrl: process.env.SEPOLIA_RPC_URL })

describe('ENS on Sepolia', () => {
  it('resolves open-models.providers.probono.eth', async () => {
    const agent = await reader.resolveAgent('open-models.providers.probono.eth')
    expect(agent).toMatchObject({
      account: '0.0.11718303',
      status: 'active',
      models: 'llama-3.3-70b',
    })
    expect(agent.block).toBeGreaterThan(12_269_507n)
  })

  it('lists the providers index', async () => {
    const names = await reader.listAgents('providers')
    expect(names).toEqual(
      expect.arrayContaining([
        'open-models.providers.probono.eth',
        'retired-node.providers.probono.eth',
      ]),
    )
  })

  it('reports the retired node as delisted to the signer', async () => {
    const resolve = providerResolver(reader)
    await expect(resolve('retired-node.providers.probono.eth')).resolves.toMatchObject({
      account: '0.0.11718303',
      status: 'delisted',
    })
  })
})
