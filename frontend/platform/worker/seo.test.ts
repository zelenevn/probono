import { afterEach, describe, expect, it, vi } from 'vitest'
import { robotsTxt, STATIC_PAGES, sitemapXml } from './seo'

afterEach(() => vi.unstubAllGlobals())

describe('robots.txt', () => {
  it('lets search engines in on the real domain, keeps them off private pages and names the sitemap', async () => {
    const text = await robotsTxt(new URL('https://platform.probono-lab.app/robots.txt')).text()
    expect(text).toContain('Allow: /')
    expect(text).toContain('Disallow: /connect/')
    expect(text).toContain('Disallow: /api/')
    expect(text).toContain('Disallow: /donor$')
    expect(text).not.toContain('Disallow: /donor/')
    expect(text).toContain('Sitemap: https://platform.probono-lab.app/sitemap.xml')
  })

  it('keeps previews and workers.dev copies out of search results', async () => {
    const text = await robotsTxt(
      new URL('https://pr-97-probono-platform.team.workers.dev/robots.txt'),
    ).text()
    expect(text).toBe('User-agent: *\nDisallow: /\n')
  })
})

describe('sitemap.xml', () => {
  const site = new URL('https://platform.probono-lab.app/sitemap.xml')

  it('lists the public pages, then every grant and lab, following the next links', async () => {
    const pages: Record<string, unknown> = {
      'https://indexer.example/grants?limit=100': {
        grants: [
          {
            grantId: 'grant-a',
            lab: 'one.labs.probono.eth',
            request: { postedAt: '2026-12-05T10:00:00Z' },
          },
        ],
        next: '/grants?limit=100&after=1',
      },
      'https://indexer.example/grants?limit=100&after=1': {
        grants: [
          {
            grantId: 'grant-b',
            lab: 'one.labs.probono.eth',
            request: { postedAt: '2026-12-06T09:00:00Z' },
          },
          { grantId: 'grant-<c>', lab: null, request: null },
        ],
        next: null,
      },
    }
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string) => Response.json(pages[input] ?? {}, { status: 200 })),
    )
    const xml = await (await sitemapXml(site, 'https://indexer.example/')).text()
    for (const path of STATIC_PAGES)
      expect(xml).toContain(`<loc>https://platform.probono-lab.app${path}</loc>`)
    expect(xml).toContain(
      '<loc>https://platform.probono-lab.app/grants/grant-a</loc><lastmod>2026-12-05</lastmod>',
    )
    expect(xml).toContain('<loc>https://platform.probono-lab.app/grants/grant-%3Cc%3E</loc></url>')
    // A lab appears once, dated by its latest grant.
    expect(xml.match(/labs\/one\.labs\.probono\.eth/g)).toHaveLength(1)
    expect(xml).toContain('/labs/one.labs.probono.eth</loc><lastmod>2026-12-06</lastmod>')
  })

  it('still lists the public pages when the indexer is down', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new Error('offline')
      }),
    )
    const response = await sitemapXml(site, 'https://indexer.example')
    expect(response.headers.get('content-type')).toContain('application/xml')
    const xml = await response.text()
    expect(xml.match(/<url>/g)).toHaveLength(STATIC_PAGES.length)
  })
})
