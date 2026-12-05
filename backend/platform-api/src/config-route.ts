import { config } from '@probono/shared'
import { saucerswapTestnet } from '@probono/tools'
import { errorMessage } from './http.ts'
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

export function watchedHealth(
  check: () => Promise<void>,
  log: (line: string) => void,
): () => Promise<boolean> {
  let wasHealthy = true
  return async () => {
    try {
      await check()
      if (!wasHealthy) log('healthz: the database answers again')
      wasHealthy = true
    } catch (error) {
      if (wasHealthy) log(`healthz: the database does not answer: ${errorMessage(error)}`)
      wasHealthy = false
    }
    return wasHealthy
  }
}

export function configRoutes(
  settings: Settings,
  policyKey: PolicyKeySource,
  healthy: () => Promise<boolean> = async () => true,
): Route[] {
  return [
    {
      method: 'GET',
      pattern: /^\/healthz$/,
      access: 'public',
      handle: async () => {
        if (await healthy().catch(() => false)) return { status: 200, body: { status: 'ok' } }
        return {
          status: 503,
          body: { error: 'database_unavailable', detail: 'the database does not answer' },
        }
      },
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
