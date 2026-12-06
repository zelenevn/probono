import { sha256Hex } from '../../shared/canonical'

/** The lab's specification, read in the browser, with its SHA-256 checked against the request. */
export type SpecRead = { text: string; matches: boolean; actual: string }

/** Read at most this much: a specification is a page of text, not a dataset. */
const MAX_BYTES = 200_000

export async function readSpec(
  url: string,
  expected: string,
  signal?: AbortSignal,
  fetchFn: typeof fetch = fetch,
): Promise<SpecRead> {
  const response = await fetchFn(url, { signal })
  if (!response.ok) throw new Error(`The specification answered HTTP ${response.status}.`)
  const body = await response.arrayBuffer()
  if (body.byteLength > MAX_BYTES) throw new Error('The specification is too large to show here.')
  const actual = await sha256Hex(body)
  return {
    text: new TextDecoder().decode(body),
    matches: actual === expected.toLowerCase(),
    actual,
  }
}

export type SpecBlock =
  | { kind: 'heading'; level: 1 | 2 | 3; text: string }
  | { kind: 'list'; items: string[] }
  | { kind: 'paragraph'; text: string }

/**
 * Just enough Markdown to read a specification: headings, bullet lists and paragraphs. Anything
 * else stays as plain text; nothing is turned into HTML, so the file cannot inject markup.
 */
export function specBlocks(text: string): SpecBlock[] {
  const blocks: SpecBlock[] = []
  let paragraph: string[] = []
  let list: string[] | null = null
  const flush = () => {
    if (paragraph.length) blocks.push({ kind: 'paragraph', text: paragraph.join(' ') })
    if (list) blocks.push({ kind: 'list', items: list })
    paragraph = []
    list = null
  }
  for (const raw of text.replace(/\r\n?/g, '\n').split('\n')) {
    const line = raw.trim()
    const heading = /^(#{1,6})\s+(.*)$/.exec(line)
    const bullet = /^[-*+]\s+(.*)$/.exec(line) ?? /^\d+[.)]\s+(.*)$/.exec(line)
    if (line === '') {
      flush()
    } else if (heading) {
      flush()
      const level = Math.min(heading[1]?.length ?? 1, 3) as 1 | 2 | 3
      blocks.push({ kind: 'heading', level, text: heading[2] ?? '' })
    } else if (bullet) {
      if (paragraph.length) {
        blocks.push({ kind: 'paragraph', text: paragraph.join(' ') })
        paragraph = []
      }
      list = [...(list ?? []), bullet[1] ?? '']
    } else if (list) {
      // A wrapped bullet line continues the last item.
      list[list.length - 1] = `${list[list.length - 1]} ${line}`
    } else {
      paragraph.push(line)
    }
  }
  flush()
  return blocks
}
