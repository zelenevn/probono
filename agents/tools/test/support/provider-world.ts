import { config } from '@probono/shared'
import { encodePaymentRequiredHeader } from '@x402/core/http'

export type FakeGateway = {
  models: string[]
  prices: { max_output_tokens: number; amount: string }[]
  payTo: string
  down?: boolean
}

export type ProviderWorld = {
  grants: unknown[]
  receipts: unknown[]
  installed: string[]
  generateSeconds: Record<string, number>
  pullFails: string[]
  gateways: Record<string, FakeGateway>
  mirror: Record<string, unknown>
  pulled: string[]
  generated: string[]
  asked: string[]
}

export function newWorld(partial: Partial<ProviderWorld> = {}): ProviderWorld {
  return {
    grants: [],
    receipts: [],
    installed: [],
    generateSeconds: {},
    pullFails: [],
    gateways: {},
    mirror: {},
    pulled: [],
    generated: [],
    asked: [],
    ...partial,
  }
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

function paymentRequired(url: string, amount: string, payTo: string): Response {
  const required = {
    x402Version: 2,
    error: 'payment_required',
    resource: { url, description: 'chat completion', mimeType: 'application/json' },
    accepts: [
      {
        scheme: 'exact',
        network: 'hedera:testnet',
        asset: config.usdc.tokenId,
        amount,
        payTo,
        maxTimeoutSeconds: 180,
        extra: { feePayer: config.facilitator.feePayer },
      },
    ],
  }
  return new Response(JSON.stringify(required), {
    status: 402,
    headers: {
      'content-type': 'application/json',
      'PAYMENT-REQUIRED': encodePaymentRequiredHeader(required as never),
    },
  })
}

async function bodyOf(init: RequestInit | undefined): Promise<Record<string, unknown>> {
  if (typeof init?.body !== 'string') return {}
  return JSON.parse(init.body) as Record<string, unknown>
}

async function ollama(world: ProviderWorld, path: string, init?: RequestInit) {
  if (path === '/api/tags') return json({ models: world.installed.map((name) => ({ name })) })
  if (path === '/api/ps') return json({ models: [] })
  const body = await bodyOf(init)
  const model = String(body.model ?? body.name ?? '')
  if (path === '/api/generate') {
    world.generated.push(model)
    if (!world.installed.includes(model)) return json({ error: 'model not found' }, 404)
    const seconds = world.generateSeconds[model] ?? 4
    return json({ eval_count: 128, eval_duration: Math.round(seconds * 1e9), done: true })
  }
  if (path === '/api/pull') {
    world.pulled.push(model)
    if (world.pullFails.includes(model)) {
      return json({ error: 'pull model manifest: file does not exist' }, 500)
    }
    if (!world.installed.includes(model)) world.installed.push(model)
    return json({ status: 'success' })
  }
  return json({ error: 'not found' }, 404)
}

async function gateway(gate: FakeGateway, url: URL, init?: RequestInit) {
  if (gate.down) throw new TypeError('fetch failed: connection refused')
  if (url.pathname === '/v1/models') {
    return json({ object: 'list', data: gate.models.map((id) => ({ id, object: 'model' })) })
  }
  if (url.pathname === '/v1/chat/completions') {
    const body = await bodyOf(init)
    if (!gate.models.includes(String(body.model))) return json({ error: 'model_not_found' }, 404)
    const limit = typeof body.max_tokens === 'number' ? body.max_tokens : null
    const tier =
      limit === null
        ? gate.prices[gate.prices.length - 1]
        : gate.prices.find((entry) => entry.max_output_tokens >= limit)
    if (!tier) return json({ error: 'max_tokens_too_large' }, 400)
    return paymentRequired(url.toString(), tier.amount, gate.payTo)
  }
  return json({ error: 'not_found' }, 404)
}

export function worldFetch(world: ProviderWorld): typeof fetch {
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : input)
    const path = url.pathname + url.search
    world.asked.push(`${url.host}${path}`)
    if (url.host === 'indexer.test') {
      if (url.pathname === '/grants') {
        return json({ grants: world.grants, next: null, indexedAt: 'g' })
      }
      if (url.pathname === '/receipts') {
        return json({ receipts: world.receipts, next: null, indexedAt: 'r' })
      }
    }
    if (url.host === 'ollama.test') return ollama(world, url.pathname, init)
    if (url.host === 'mirror.test' || url.host === new URL(config.mirrorNodeUrl).host) {
      if (url.pathname === '/api/v1/network/exchangerate') {
        return json({ current_rate: { cent_equivalent: 126_000, hbar_equivalent: 30_000 } })
      }
      if (url.pathname === '/api/v1/transactions') {
        return json(world.mirror.transactions ?? { transactions: [], links: { next: null } })
      }
      return json({ _status: { messages: [{ message: 'Not found' }] } }, 404)
    }
    const gate = world.gateways[url.host]
    if (gate) return gateway(gate, url, init)
    throw new TypeError(`fetch failed: no route to ${url.host}`)
  }) as typeof fetch
}

export function paidReceipts(model: string, count: number, nowMs: number, tokensOut = 100) {
  return Array.from({ length: count }, (_, index) => ({
    state: 'valid',
    postedAt: new Date(nowMs - (index + 1) * 60_000).toISOString(),
    message: { model, provider: 'other.providers.probono.eth', tokensOut },
  }))
}
