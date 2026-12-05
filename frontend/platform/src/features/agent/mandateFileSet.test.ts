import { describe, expect, it } from 'vitest'
import {
  DEFAULT_DRAFT,
  type FilesDraft,
  fileText,
  MANDATE_FIELDS,
  mandateFile,
  TREASURY_POLICY_FIELDS,
  treasuryPolicyFile,
  validateFiles,
} from './mandateFileSet'

// The acceptance rules of the agent tools, restated from agents/tools/src/mandate.ts
// (parseMandate) and agents/tools/src/treasury-policy.ts (parseTreasuryPolicy). The frontend may
// not import them, so this mirror is what the files are checked against.
const usdcText = /^(0|[1-9][0-9]*)(\.[0-9]{1,6})?$/
const hbarText = /^(0|[1-9][0-9]*)(\.[0-9]{1,8})?$/
const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v)

function parseMandate(value: unknown): true {
  if (!isRecord(value)) throw new Error('must be a JSON object')
  const unknown = Object.keys(value).filter(
    (f) => !['maxPerGrantUsdc', 'maxSharePercent', 'totalBudgetUsdc'].includes(f),
  )
  if (unknown.length > 0) throw new Error(`unknown fields: ${unknown.join(', ')}`)
  const share = value.maxSharePercent
  if (typeof share !== 'number' || !Number.isInteger(share) || share < 1 || share > 100)
    throw new Error('maxSharePercent')
  for (const f of ['maxPerGrantUsdc', 'totalBudgetUsdc'])
    if (typeof value[f] !== 'string' || !usdcText.test(value[f] as string)) throw new Error(f)
  return true
}

const policyFields = [
  'maxSwapHbar',
  'maxDailyHbar',
  'maxSlippageBps',
  'maxDeviationBps',
  'maxQuoteAgeSeconds',
  'minReserveHbar',
  'verifiedGrantsOnly',
]

function parseTreasuryPolicy(doc: unknown): true {
  if (!isRecord(doc)) throw new Error('must be a JSON object')
  const unknown = Object.keys(doc).filter((f) => !policyFields.includes(f))
  if (unknown.length > 0) throw new Error(`unknown fields: ${unknown.join(', ')}`)
  const missing = policyFields.filter((f) => !(f in doc))
  if (missing.length > 0) throw new Error(`missing ${missing.join(', ')}`)
  if (typeof doc.verifiedGrantsOnly !== 'boolean') throw new Error('verifiedGrantsOnly')
  for (const f of ['maxSwapHbar', 'maxDailyHbar', 'minReserveHbar'])
    if (typeof doc[f] !== 'string' || !hbarText.test(doc[f] as string)) throw new Error(f)
  const whole = (f: string, max: number) => {
    const v = doc[f]
    if (typeof v !== 'number' || !Number.isSafeInteger(v) || v < 0 || v > max) throw new Error(f)
  }
  whole('maxSlippageBps', 10_000)
  whole('maxDeviationBps', 10_000)
  whole('maxQuoteAgeSeconds', 3_600)
  return true
}

const roundTrip = (value: object) => JSON.parse(fileText(value)) as unknown

describe('the donor agent files', () => {
  it('default to the examples in the plugin README', () => {
    expect(roundTrip(mandateFile(DEFAULT_DRAFT))).toEqual({
      maxPerGrantUsdc: '0.05',
      maxSharePercent: 50,
      totalBudgetUsdc: '1.00',
    })
    expect(roundTrip(treasuryPolicyFile(DEFAULT_DRAFT))).toEqual({
      maxSwapHbar: '25',
      maxDailyHbar: '50',
      maxSlippageBps: 100,
      maxDeviationBps: 500,
      maxQuoteAgeSeconds: 120,
      minReserveHbar: '2',
      verifiedGrantsOnly: true,
    })
  })

  it('carry exactly the fields the tools accept, no more', () => {
    expect(Object.keys(mandateFile(DEFAULT_DRAFT)).sort()).toEqual([...MANDATE_FIELDS].sort())
    expect(Object.keys(treasuryPolicyFile(DEFAULT_DRAFT)).sort()).toEqual(
      [...TREASURY_POLICY_FIELDS].sort(),
    )
    expect([...TREASURY_POLICY_FIELDS].sort()).toEqual([...policyFields].sort())
    expect(JSON.stringify(mandateFile(DEFAULT_DRAFT))).not.toMatch(/research|donor|policy/i)
  })

  const edits: Partial<FilesDraft>[] = [
    {},
    { maxPerGrantUsdc: ' 0.123456 ', totalBudgetUsdc: '10', maxSharePercent: '100' },
    { maxSharePercent: '1', maxPerGrantUsdc: '0', totalBudgetUsdc: '0' },
    { maxSwapHbar: '0.00000001', maxDailyHbar: '1000.5', minReserveHbar: '0' },
    { maxSlippageBps: '0', maxDeviationBps: '10000', maxQuoteAgeSeconds: '3600' },
    { verifiedGrantsOnly: false },
  ]

  it.each(edits)('pass the tools’ parsers whenever the form is valid (%o)', (edit) => {
    const draft = { ...DEFAULT_DRAFT, ...edit }
    expect(validateFiles(draft)).toEqual({})
    expect(parseMandate(roundTrip(mandateFile(draft)))).toBe(true)
    expect(parseTreasuryPolicy(roundTrip(treasuryPolicyFile(draft)))).toBe(true)
  })

  const bad: [Partial<FilesDraft>, keyof FilesDraft][] = [
    [{ maxSharePercent: '0' }, 'maxSharePercent'],
    [{ maxSharePercent: '101' }, 'maxSharePercent'],
    [{ maxSharePercent: '50.5' }, 'maxSharePercent'],
    [{ maxPerGrantUsdc: '0.1234567' }, 'maxPerGrantUsdc'],
    [{ maxPerGrantUsdc: '01' }, 'maxPerGrantUsdc'],
    [{ totalBudgetUsdc: '1e3' }, 'totalBudgetUsdc'],
    [{ maxPerGrantUsdc: '2', totalBudgetUsdc: '1' }, 'maxPerGrantUsdc'],
    [{ maxSwapHbar: '0.123456789' }, 'maxSwapHbar'],
    [{ maxSwapHbar: '60', maxDailyHbar: '50' }, 'maxSwapHbar'],
    [{ minReserveHbar: '-1' }, 'minReserveHbar'],
    [{ maxSlippageBps: '10001' }, 'maxSlippageBps'],
    [{ maxDeviationBps: '1.5' }, 'maxDeviationBps'],
    [{ maxQuoteAgeSeconds: '3601' }, 'maxQuoteAgeSeconds'],
  ]

  it.each(bad)('refuse what the tools would refuse (%o)', (edit, field) => {
    expect(validateFiles({ ...DEFAULT_DRAFT, ...edit })).toHaveProperty(field)
  })
})
