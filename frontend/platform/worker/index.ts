// Platform Worker: serves /api/* and leaves everything else to static assets.
// Sign-in (HIP-820 hedera_signMessage, verified against the Mirror Node key) and
// lab applications in D1 arrive in milestone 4. See
// docs/decisions/2026-12-03-frontend-stack.md#lab-sign-in-and-applications.

interface Env {
  ASSETS: Fetcher
  // DB: D1Database
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
  })

export default {
  async fetch(request, env) {
    const { pathname } = new URL(request.url)

    if (pathname === '/api/health') {
      return json({ ok: true })
    }

    if (pathname.startsWith('/api/auth/') || pathname.startsWith('/api/applications')) {
      return json({ error: 'not_implemented', detail: 'Lab sign-in ships in milestone 4.' }, 501)
    }

    if (pathname.startsWith('/api/')) {
      return json({ error: 'not_found' }, 404)
    }

    return env.ASSETS.fetch(request)
  },
} satisfies ExportedHandler<Env>
