import { config } from '@probono/shared'
import { saucerswapTestnet } from '@probono/tools'
import type { PolicyKeySource } from './policy-key.ts'
import type { Route } from './server.ts'
import type { Settings } from './settings.ts'

const PLUGIN_MARKETPLACE = 'zelenevn/probono'
const PLUGIN_NAME = 'probono'

function ensNames(): Record<string, string> {
  return Object.fromEntries(
    config.ens.namespaces.map((namespace) => [namespace, `${namespace}.${config.ens.parent}`]),
  )
}

export function configRoutes(settings: Settings, policyKey: PolicyKeySource): Route[] {
  return [
    {
      method: 'GET',
      pattern: /^\/healthz$/,
      access: 'public',
      handle: async () => ({ status: 200, body: { status: 'ok' } }),
    },
    {
      method: 'GET',
      pattern: /^\/config$/,
      access: 'public',
      handle: async () => {
        const key = await policyKey()
        return {
          status: 200,
          body: {
            network: config.network,
            policySigner: {
              url: settings.signerPublicUrl,
              policyKey: key,
              reachable: key !== null,
            },
            webRunner: { url: settings.webRunnerUrl },
            topics: { requestFeed: settings.requestTopicId, receiptLog: settings.receiptTopicId },
            usdc: { tokenId: config.usdc.tokenId, decimals: config.usdc.decimals },
            facilitatorFeePayer: config.facilitator.feePayer,
            swap: {
              router: saucerswapTestnet.router,
              whbar: saucerswapTestnet.whbar,
              pair: saucerswapTestnet.pair,
            },
            ens: ensNames(),
            plugin: {
              marketplace: PLUGIN_MARKETPLACE,
              name: PLUGIN_NAME,
              version: settings.pluginVersion,
            },
          },
        }
      },
    },
  ]
}
