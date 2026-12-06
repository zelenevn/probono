import { useEffect } from 'react'

// The <head> of each platform page: title, description, canonical address and whether search
// engines may index it. Layout sets the route's defaults before any screen renders (layout
// effect); detail screens then name their grant or lab with usePageMeta (passive effect), so
// theirs always wins. index.html carries the site-wide social preview.

export type PageMeta = {
  title: string
  description: string
  /** false: wallet-only, private or missing pages ask search engines not to index them. */
  index: boolean
}

const SITE = 'Probono'

/** Previews (workers.dev) and local builds stay out of search results on every page. */
const PREVIEW_HOST = /(\.workers\.dev|^localhost|^127\.0\.0\.1)$/

export const DEFAULT_DESCRIPTION =
  'Research grants funded by donors and spent on AI compute. Every gift, payment, receipt and report is public on Hedera.'

/** First match wins. Paths without a match get the grants list's description and noindex. */
const ROUTES: [RegExp, PageMeta][] = [
  [
    /^\/$/,
    {
      title: 'Research grants',
      description:
        'Every grant on Probono, from first gift to final report. Budgets and spending in USDC, and every payment links to HashScan.',
      index: true,
    },
  ],
  [/^\/grants\/[^/]+$/, { title: 'Grant', description: DEFAULT_DESCRIPTION, index: true }],
  [
    /^\/payments$/,
    {
      title: 'Payments',
      description:
        'Every USDC payment from a grant to a model provider, read from the Hedera ledger, with the receipt the provider posted for it.',
      index: true,
    },
  ],
  [
    /^\/providers$/,
    {
      title: 'Model providers',
      description:
        'The AI model providers grants can pay, with their models and prices, read live from their ENS records.',
      index: true,
    },
  ],
  [
    /^\/providers\/apply$/,
    {
      title: 'Apply as a provider',
      description:
        'List your AI model gateway on Probono so research grants can pay for its calls in USDC on Hedera.',
      index: true,
    },
  ],
  [
    /^\/lab$/,
    {
      title: 'Apply as a lab',
      description:
        'Get a lab name on Probono so donors can fund the AI compute your research needs. Applications and reviews are public.',
      index: true,
    },
  ],
  [
    /^\/labs\/[^/]+$/,
    {
      title: 'Lab usage',
      description:
        "A lab's grants, with what each one raised, spent and returned, read from the ledger.",
      index: true,
    },
  ],
  [
    /^\/agents$/,
    {
      title: 'Donor agents',
      description:
        'Let an AI agent fund research grants for you, within limits you set. Every gift and swap it makes is public.',
      index: true,
    },
  ],
  [
    /^\/donor\/apply$/,
    {
      title: 'Apply to donate',
      description:
        'Get a donor name on Probono. Labs and reviewers see who funds their requests, and every gift is public.',
      index: true,
    },
  ],
  [
    /^\/decisions\/[^/]+$/,
    {
      title: 'Agent decision',
      description: "A donor agent's swap decision, with the checks it ran, posted to Hedera.",
      index: true,
    },
  ],
  // A wallet's own pages and private links: useful only to the person holding them.
  [/^\/donor$/, { title: 'Your giving', description: DEFAULT_DESCRIPTION, index: false }],
  [/^\/lab\/name$/, { title: 'Your lab name', description: DEFAULT_DESCRIPTION, index: false }],
  [
    /^\/lab\/workspace$/,
    { title: 'Lab workspace', description: DEFAULT_DESCRIPTION, index: false },
  ],
  [/^\/owner$/, { title: 'Agent owner', description: DEFAULT_DESCRIPTION, index: false }],
  [
    /^\/connect\/[^/]+$/,
    { title: 'Connect an agent', description: DEFAULT_DESCRIPTION, index: false },
  ],
]

const NOT_FOUND: PageMeta = {
  title: 'Page not found',
  description: DEFAULT_DESCRIPTION,
  index: false,
}

export function routeMeta(pathname: string): PageMeta {
  const path = pathname.length > 1 ? pathname.replace(/\/+$/, '') : pathname
  return ROUTES.find(([pattern]) => pattern.test(path))?.[1] ?? NOT_FOUND
}

export const documentTitle = (title: string) => `${title} · ${SITE}`

/** Puts the meta into <head>. The canonical address drops the query and the hash. */
export function applyMeta(meta: PageMeta, pathname: string) {
  document.title = documentTitle(meta.title)
  setMeta('name', 'description', meta.description)
  const indexable = meta.index && !PREVIEW_HOST.test(window.location.hostname)
  setMeta('name', 'robots', indexable ? 'index, follow' : 'noindex')
  setMeta('property', 'og:title', meta.title)
  setMeta('property', 'og:description', meta.description)
  const canonical = `${window.location.origin}${pathname}`
  setMeta('property', 'og:url', canonical)
  let link = document.head.querySelector<HTMLLinkElement>('link[rel="canonical"]')
  if (!link) {
    link = document.createElement('link')
    link.rel = 'canonical'
    document.head.append(link)
  }
  link.href = canonical
}

function setMeta(attribute: 'name' | 'property', key: string, content: string) {
  let tag = document.head.querySelector<HTMLMetaElement>(`meta[${attribute}="${key}"]`)
  if (!tag) {
    tag = document.createElement('meta')
    tag.setAttribute(attribute, key)
    document.head.append(tag)
  }
  tag.content = content
}

/** Short enough for a search result: whole words, at most `max` characters. */
export function clip(text: string, max = 155): string {
  const flat = text.replace(/\s+/g, ' ').trim()
  if (flat.length <= max) return flat
  const cut = flat.slice(0, max - 1)
  return `${cut.slice(0, cut.lastIndexOf(' ') > 0 ? cut.lastIndexOf(' ') : cut.length)}…`
}

/**
 * A screen's own title and description, once its data is in (null until then). Runs after
 * Layout's route defaults, so it wins.
 */
export function usePageMeta(meta: Partial<PageMeta> | null, pathname: string) {
  const title = meta?.title
  const description = meta?.description
  const index = meta?.index
  useEffect(() => {
    if (title === undefined && description === undefined && index === undefined) return
    const base = routeMeta(pathname)
    applyMeta(
      {
        title: title ?? base.title,
        description: description ? clip(description) : base.description,
        index: index ?? base.index,
      },
      pathname,
    )
  }, [title, description, index, pathname])
}
