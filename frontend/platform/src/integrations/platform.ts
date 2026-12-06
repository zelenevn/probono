import { queryOptions, useQuery } from '@tanstack/react-query'
import { z } from 'zod'
import { env } from './env'
import { probono } from './probono'

// The platform API (VITE_PLATFORM_API_URL): configuration, applications, request checks, and the
// hosting of specifications and reports. Errors always come as { error, detail }. A 502 means the
// service could not read ENS, the Mirror Node or a neighbour service: not the user's fault.

const entityId = z.string().regex(/^0\.0\.\d+$/)

export const platformConfig = z.object({
  network: z.string(),
  policySigner: z.object({
    url: z.url(),
    policyKey: z.string().nullable(),
    reachable: z.boolean(),
  }),
  webRunner: z.object({ url: z.url() }),
  topics: z.object({ requestFeed: entityId, receiptLog: entityId }),
  usdc: z.object({ tokenId: entityId, decimals: z.number().int().nonnegative() }),
  facilitatorFeePayer: entityId,
  swap: z.object({ router: entityId, whbar: entityId, pair: entityId }),
  ens: z.object({ labs: z.string(), donors: z.string(), providers: z.string() }),
  plugin: z.object({ marketplace: z.string(), name: z.string(), version: z.string() }),
})
export type PlatformConfig = z.infer<typeof platformConfig>

/** A failed call to one of the platform services, with the code from the `{ error, detail }` body. */
export class ServiceError extends Error {
  override name = 'ServiceError'
  constructor(
    /** HTTP status, or null when the service could not be reached. */
    readonly status: number | null,
    /** Machine code: the body's `error`, or `unreachable` / `http_<status>` / `bad_response`. */
    readonly code: string,
    detail: string,
  ) {
    super(detail)
  }
  /** The service failed on its side (5xx, unreachable): worth a retry, not the user's fault. */
  get retryable(): boolean {
    return this.status === null || this.status >= 500
  }
}

export const platformApiConfigured = (): boolean => Boolean(env.platformApiUrl)

export function platformUrl(path: string): string {
  if (!env.platformApiUrl) {
    throw new ServiceError(
      null,
      'not_configured',
      'This site is not set up to reach the platform service.',
    )
  }
  return `${env.platformApiUrl}${path}`
}

type JsonInit = { method?: string; body?: unknown; token?: string; signal?: AbortSignal }

/**
 * JSON request to a platform service. Resolves with the parsed body on 2xx, throws ServiceError
 * otherwise. `schema` validates the answer; a body that does not match is `bad_response`.
 */
export async function serviceJson<T>(
  url: string,
  schema: z.ZodType<T>,
  init: JsonInit = {},
): Promise<T> {
  const headers: Record<string, string> = { accept: 'application/json' }
  if (init.body !== undefined) headers['content-type'] = 'application/json'
  if (init.token) headers.authorization = `Bearer ${init.token}`
  let response: Response
  try {
    response = await fetch(url, {
      method: init.method ?? (init.body === undefined ? 'GET' : 'POST'),
      headers,
      body: init.body === undefined ? undefined : JSON.stringify(init.body),
      signal: init.signal,
    })
  } catch (cause) {
    if (cause instanceof DOMException && cause.name === 'AbortError') throw cause
    throw new ServiceError(null, 'unreachable', 'The service could not be reached.')
  }
  let body: unknown = null
  try {
    body = await response.json()
  } catch {
    // Not JSON: decided by the status below.
  }
  if (!response.ok) {
    const parsed = z.object({ error: z.string(), detail: z.string().optional() }).safeParse(body)
    throw new ServiceError(
      response.status,
      parsed.success ? parsed.data.error : `http_${response.status}`,
      parsed.success
        ? (parsed.data.detail ?? parsed.data.error)
        : `The service answered ${response.status}.`,
    )
  }
  const parsed = schema.safeParse(body)
  if (!parsed.success) {
    throw new ServiceError(
      response.status,
      'bad_response',
      'The service sent an unexpected answer.',
    )
  }
  return parsed.data
}

let configPromise: Promise<PlatformConfig> | null = null

/** GET /config, read once per page load and cached. A failed read is retried on the next call. */
export function loadConfig(): Promise<PlatformConfig> {
  if (!configPromise) {
    configPromise = serviceJson(platformUrl('/config'), platformConfig).catch((error) => {
      configPromise = null
      throw error
    })
  }
  return configPromise
}

export const configQueryKey = ['platform', 'config'] as const

export const platformConfigQuery = queryOptions({
  queryKey: configQueryKey,
  queryFn: loadConfig,
  staleTime: Number.POSITIVE_INFINITY,
  gcTime: Number.POSITIVE_INFINITY,
  retry: 1,
})

export function usePlatformConfig() {
  return useQuery({ ...platformConfigQuery, enabled: platformApiConfigured() })
}

/** Network values from /config when it has loaded, otherwise the built-in testnet constants. */
export function networkFrom(config: PlatformConfig | undefined) {
  return {
    requestTopic: config?.topics.requestFeed ?? probono.topics.requests.id,
    receiptTopic: config?.topics.receiptLog ?? probono.topics.receipts.id,
    usdc: config?.usdc ?? probono.usdc,
    swap: config?.swap ?? probono.swap,
    ens: config?.ens ?? probono.ens,
  }
}
