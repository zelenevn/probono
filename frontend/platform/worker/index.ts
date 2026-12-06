// Platform Worker: serves /api/*, robots.txt and sitemap.xml, and leaves everything else to
// static assets.
// Sign-in (HIP-820 hedera_signMessage, verified against the Mirror Node key) is not built yet:
// /api/auth/* answers 501. /api/applications accepts signed applications but, until the
// backend decision, only checks their shape and logs them (see ./applications.ts).
// See docs/decisions/2026-12-03-frontend-stack.md#lab-sign-in-and-applications.

import { handleApplications } from './applications'
import { robotsTxt, sitemapXml } from './seo'

interface Env {
  ASSETS: Fetcher
  /** The grants indexer, for the sitemap (wrangler.jsonc vars). */
  INDEXER_URL?: string
  // DB: D1Database
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
  })

export default {
  async fetch(request, env) {
    const url = new URL(request.url)
    const { pathname } = url

    if (pathname === '/robots.txt') return robotsTxt(url)
    if (pathname === '/sitemap.xml') return sitemapXml(url, env.INDEXER_URL)

    if (pathname === '/api/health') {
      return json({ ok: true })
    }

    if (pathname.startsWith('/api/auth/')) {
      return json({ error: 'not_implemented', detail: 'Wallet sign-in is not built yet.' }, 501)
    }

    if (pathname === '/api/applications' || pathname.startsWith('/api/applications/')) {
      return handleApplications(request, pathname)
    }

    if (pathname.startsWith('/api/')) {
      return json({ error: 'not_found' }, 404)
    }

    return env.ASSETS.fetch(request)
  },
} satisfies ExportedHandler<Env>
