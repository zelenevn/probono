// Suggestions for the application forms: a name label from the organisation's name or website,
// tidy web addresses, and where a provider gateway lists its models. Pure functions; the hooks
// in useAutofill.ts apply them without overwriting what the applicant typed.

const LABEL_MAX = 32

/** "Node A Compute" → "node-a-compute": lowercase ASCII letters, digits and single hyphens. */
export function slugify(text: string): string {
  const slug = text
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/&/g, ' and ')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
  const cut = slug.slice(0, LABEL_MAX).replace(/-+$/, '')
  return cut.length >= 3 ? cut : ''
}

/** "https://www.node-a.org/about" → "node-a"; "genomics.uni.edu" → "genomics-uni". */
export function labelFromWebsite(website: string): string {
  const trimmed = website.trim()
  if (!trimmed) return ''
  let host: string
  try {
    host = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`)
      .hostname
  } catch {
    return ''
  }
  const parts = host.split('.').filter((p) => p && p !== 'www')
  if (parts.length > 1) parts.pop() // the top-level domain
  return slugify(parts.join(' '))
}

/** The label to suggest: from the name first, else from the website. */
export const suggestLabel = (name: string, website: string) =>
  slugify(name) || labelFromWebsite(website)

const hasScheme = (url: string) => /^[a-z][a-z0-9+.-]*:\/\//i.test(url)
const looksLikeHost = (url: string) => /^[^\s/]+\.[^\s/]+/.test(url)

/** "example.org" → "https://example.org". Anything else is left as typed. */
export function tidyWebsite(url: string): string {
  const trimmed = url.trim()
  if (!trimmed || hasScheme(trimmed) || !looksLikeHost(trimmed)) return trimmed
  return `https://${trimmed}`
}

/**
 * "gateway.example.org" → "https://gateway.example.org/v1"; a trailing slash goes. A path other
 * than the root is kept as typed: the gateway may sit under a prefix.
 */
export function tidyGateway(url: string): string {
  const withScheme = tidyWebsite(url)
  let parsed: URL
  try {
    parsed = new URL(withScheme)
  } catch {
    return withScheme
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return withScheme
  const path = parsed.pathname.replace(/\/+$/, '')
  return `${parsed.origin}${path || '/v1'}${parsed.search}`
}

/** Where an OpenAI-style gateway lists its models, or null if the address is not http(s). */
export function modelsUrl(endpoint: string): string | null {
  try {
    const parsed = new URL(endpoint.trim())
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return null
    return `${parsed.origin}${parsed.pathname.replace(/\/+$/, '')}/models`
  } catch {
    return null
  }
}

/** The ids in an OpenAI-style `{ data: [{ id }] }` model list, in order, without repeats. */
export function modelIds(body: unknown): string[] | null {
  if (
    typeof body !== 'object' ||
    body === null ||
    !Array.isArray((body as { data?: unknown }).data)
  )
    return null
  const ids = (body as { data: unknown[] }).data
    .map((m) => (typeof m === 'object' && m !== null ? (m as { id?: unknown }).id : null))
    .filter((id): id is string => typeof id === 'string' && id.length > 0)
  return [...new Set(ids)]
}
