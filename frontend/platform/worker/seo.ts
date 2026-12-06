// robots.txt and sitemap.xml for the platform. The Worker answers both (wrangler.jsonc routes
// them here), so they follow the host: preview and workers.dev copies ask not to be indexed,
// and the sitemap lists every grant and lab the indexer knows.

/** Public pages worth a search result. Grants and labs are added from the indexer. */
export const STATIC_PAGES = ['/', '/payments', '/providers', '/lab', '/providers/apply', '/agents']

/** Pages that only mean something with a wallet, or that carry private pairing codes. */
const PRIVATE_PAGES = ['/api/', '/connect/', '/owner', '/lab/workspace', '/lab/name', '/donor$']

const SITEMAP_PAGES = 20
const PAGE_SIZE = 100

/** workers.dev hosts are previews or copies of the custom domain: never index them. */
export const isPreviewHost = (hostname: string) =>
  hostname.endsWith('.workers.dev') || hostname === 'localhost' || hostname === '127.0.0.1'

export function robotsTxt(url: URL): Response {
  const body = isPreviewHost(url.hostname)
    ? 'User-agent: *\nDisallow: /\n'
    : [
        'User-agent: *',
        'Allow: /',
        ...PRIVATE_PAGES.map((path) => `Disallow: ${path}`),
        '',
        `Sitemap: ${url.origin}/sitemap.xml`,
        '',
      ].join('\n')
  return new Response(body, {
    headers: {
      'content-type': 'text/plain; charset=utf-8',
      'cache-control': 'public, max-age=3600',
    },
  })
}

type IndexedGrant = {
  grantId: string
  lab?: string | null
  request?: { postedAt?: string | null } | null
}

type GrantPage = { grants?: IndexedGrant[]; next?: string | null }

/** Every grant the indexer lists, following `next` links; an error ends the walk early. */
async function readGrants(indexerUrl: string): Promise<IndexedGrant[]> {
  const grants: IndexedGrant[] = []
  let next: string | null = `${indexerUrl}/grants?limit=${PAGE_SIZE}`
  for (let page = 0; next && page < SITEMAP_PAGES; page++) {
    try {
      const response: Response = await fetch(next, { headers: { accept: 'application/json' } })
      if (!response.ok) break
      const body = (await response.json()) as GrantPage
      grants.push(...(body.grants ?? []))
      next = body.next ? new URL(body.next, indexerUrl).toString() : null
    } catch {
      break
    }
  }
  return grants
}

const escapeXml = (text: string) =>
  text.replace(
    /[<>&'"]/g,
    (c) => `&${{ '<': 'lt', '>': 'gt', '&': 'amp', "'": 'apos', '"': 'quot' }[c]};`,
  )

const day = (iso: string | null | undefined) =>
  iso && /^\d{4}-\d{2}-\d{2}/.test(iso) ? iso.slice(0, 10) : null

export async function sitemapXml(url: URL, indexerUrl: string | undefined): Promise<Response> {
  const grants = indexerUrl ? await readGrants(indexerUrl.replace(/\/$/, '')) : []
  const entries: { path: string; lastmod: string | null }[] = STATIC_PAGES.map((path) => ({
    path,
    lastmod: null,
  }))
  const labs = new Map<string, string | null>()
  for (const grant of grants) {
    const posted = day(grant.request?.postedAt)
    entries.push({ path: `/grants/${encodeURIComponent(grant.grantId)}`, lastmod: posted })
    if (grant.lab) {
      const latest = labs.get(grant.lab) ?? null
      labs.set(grant.lab, latest && posted && latest > posted ? latest : (posted ?? latest))
    }
  }
  for (const [lab, lastmod] of labs)
    entries.push({ path: `/labs/${encodeURIComponent(lab)}`, lastmod })

  const body = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">',
    ...entries.map(
      ({ path, lastmod }) =>
        `  <url><loc>${escapeXml(url.origin + path)}</loc>${lastmod ? `<lastmod>${lastmod}</lastmod>` : ''}</url>`,
    ),
    '</urlset>',
    '',
  ].join('\n')
  return new Response(body, {
    headers: {
      'content-type': 'application/xml; charset=utf-8',
      'cache-control': 'public, max-age=3600',
    },
  })
}
