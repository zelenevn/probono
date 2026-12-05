import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { proto } from '@hiero-ledger/proto'
import type { Key } from '@hiero-ledger/sdk'

export function mirrorForm(key: Key) {
  const bytes = proto.Key.encode(key._toProtobufKey()).finish()
  return { _type: 'ProtobufEncoded', key: Buffer.from(bytes).toString('hex') }
}

export type FailingRoutes = 'all' | string[]

export function tableFetch(table: Record<string, unknown>, failing: FailingRoutes = []) {
  return (async (input: URL | string) => {
    const url = new URL(input)
    const key = `${url.pathname}${url.search}`
    if (failing === 'all' || failing.some((part) => key.includes(part))) {
      return new Response('unavailable', { status: 503 })
    }
    if (!(key in table)) return new Response('missing', { status: 404 })
    return new Response(JSON.stringify(table[key]))
  }) as typeof fetch
}

export function tempRegistryPath(prefix: string): string {
  return join(mkdtempSync(join(tmpdir(), `signer-${prefix}-`)), 'grants.json')
}
