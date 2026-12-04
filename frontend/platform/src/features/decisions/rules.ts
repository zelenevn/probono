/**
 * Consistency rules for a treasury decision and its swap, shared by the indexer draft contract
 * (api.ts) and the live HCS records (messages.ts, derive.ts), so both reject the same
 * contradictions: approved ⇔ no failed rule, rejected ⇒ a failed rule and no swap, a swap only
 * for an approved decision, and a swap never below its own minimum out.
 */

export type Issue = { path: (string | number)[]; message: string }

export type Verdict = 'approved' | 'rejected'

/** The verdict, its failed rule and whether a swap is attached agree. */
export function verdictIssues(d: {
  verdict: Verdict
  failedRule?: string | null
  hasSwap: boolean
}): Issue[] {
  const issues: Issue[] = []
  const failed = d.failedRule !== null && d.failedRule !== undefined
  if (d.verdict === 'approved' && failed) {
    issues.push({
      path: ['failedRule'],
      message: 'An approved decision cannot name a failed rule.',
    })
  }
  if (d.verdict === 'rejected' && !failed) {
    issues.push({
      path: ['failedRule'],
      message: 'A rejected decision must name the rule that failed.',
    })
  }
  if (d.hasSwap && d.verdict !== 'approved') {
    issues.push({ path: ['swap'], message: 'Only an approved decision can execute a swap.' })
  }
  return issues
}

/** A swap that returned less than its minimum out contradicts itself. */
export const swapIssues = (s: { usdcOut: bigint; minOut: bigint }): Issue[] =>
  s.usdcOut < s.minOut
    ? [{ path: ['usdcOut'], message: 'The swap returned less than its minimum out.' }]
    : []
