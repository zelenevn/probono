import { sampleAt } from '../../shared/sampleTime'

// Sample responses in the draft indexer format (see ./api.ts).
// Replace with an agreed real example once the indexer owner confirms the contract.
// Amounts are integer strings in USDC's smallest unit (6 decimals).

const usdc = (display: string) => {
  const [int = '0', frac = ''] = display.split('.')
  return {
    value: `${int}${frac.padEnd(6, '0')}`.replace(/^0+(?=\d)/, ''),
    decimals: 6,
    symbol: 'USDC',
  }
}

/** Mirror Node transaction ID from the payer, a UTC time and the nanoseconds part. */
const tx = (payer: string, iso: string, nanos: string) =>
  `${payer}-${Date.parse(iso) / 1000}-${nanos}`

const providers = {
  inference: { ensName: 'inference.providers.probono.eth', account: '0.0.4827115' },
  sequence: { ensName: 'sequence.providers.probono.eth', account: '0.0.4827342' },
  embed: { ensName: 'embed.providers.probono.eth', account: '0.0.4827509' },
}

const labs = {
  genomics: { ensName: 'genomics-lab.labs.probono.eth', account: '0.0.4823117' },
  climate: { ensName: 'climate-lab.labs.probono.eth', account: '0.0.4823402' },
  materials: { ensName: 'materials-lab.labs.probono.eth', account: '0.0.4823561' },
  sleep: { ensName: 'sleep-lab.labs.probono.eth', account: '0.0.4823688' },
  epi: { ensName: 'epi-lab.labs.probono.eth', account: '0.0.4823745' },
  cryo: { ensName: 'cryo-lab.labs.probono.eth', account: '0.0.4823019' },
  structure: { ensName: 'structure-lab.labs.probono.eth', account: '0.0.4846120' },
}

/** The mock wallet (shared/wallet/mockDriver.ts): its gifts show on /donor as "Your giving". */
const SAMPLE_WALLET = '0.0.4823001'

const RECEIPT_TOPIC = '0.0.4790500'
const REPORT_TOPIC = '0.0.4790501'

/**
 * Every sample report points at one small PDF served by the platform itself
 * (platform/public/samples), so the report link works in previews. The hash and
 * size are those of that file: `sha256sum platform/public/samples/report-0142.pdf`.
 */
const SAMPLE_REPORT = {
  url: '/samples/report-0142.pdf',
  sha256: '291214e38cb3251d95dc54433f77343e547968a05634298a509e671eb0ac7d8d',
  mediaType: 'application/pdf',
  sizeBytes: 692,
}

type Provider = keyof typeof providers
const unitPrices: Record<Provider, { model: string; price: string }> = {
  inference: { model: 'llama-3.3-70b', price: '0.035' },
  sequence: { model: 'deepseek-r1', price: '0.070' },
  embed: { model: 'bge-m3', price: '0.002' },
}

const payment = (
  payer: string,
  who: Provider,
  calls: number,
  total: string,
  status: 'authorised' | 'settled' | 'matched' | 'unmatched' | 'expired',
  createdAt: string,
  nanos: string,
  sequence: number,
) => ({
  txId: tx(payer, createdAt, nanos),
  provider: { ...providers[who], ensBlock: 7_231_488 - (sequence % 7) * 113 },
  model: unitPrices[who].model,
  calls,
  unitPrice: usdc(unitPrices[who].price),
  amount: usdc(total),
  status,
  createdAt,
  receipt:
    status === 'matched'
      ? {
          state: 'recorded',
          sha256: `3b7e0c9a${sequence.toString(16).padStart(4, '0')}e1d2a4c6b8f0e2d4c6b8a0f2e4d6c8b0a2f4e6d8c0b27d3c5e18`,
          hcs: { topicId: RECEIPT_TOPIC, sequence },
        }
      : status === 'expired' || status === 'unmatched'
        ? { state: 'missing', sha256: null, hcs: null }
        : { state: 'pending', sha256: null, hcs: null },
})

const planLine = (who: Provider, calls: number, subtotal: string) => ({
  provider: providers[who],
  model: unitPrices[who].model,
  unitPrice: usdc(unitPrices[who].price),
  calls,
  subtotal: usdc(subtotal),
})

const counts = (
  c: Partial<Record<'authorised' | 'settled' | 'matched' | 'unmatched' | 'expired', number>>,
) => {
  const all = { authorised: 0, settled: 0, matched: 0, unmatched: 0, expired: 0, ...c }
  return { total: Object.values(all).reduce((a, b) => a + b, 0), ...all }
}

const kidneyPayer = labs.genomics.account

export const kidneyGrant = {
  id: '0142',
  title: 'Variant effect prediction for rare kidney disease',
  summary:
    'Scored 1,200 variants of uncertain significance in PKD1, PKD2 and COL4A5 and flagged 166 for wet-lab follow-up.',
  field: 'Genomics',
  lab: labs.genomics,
  status: 'closed',
  grantAccount: '0.0.4851290',
  budget: usdc('500.00'),
  raised: usdc('500.00'),
  spent: usdc('425.20'),
  refunded: usdc('74.80'),
  donors: 12,
  matchedPayments: 184,
  fundingDeadline: sampleAt('2025-12-03T18:00:00Z'),
  spendingDeadline: sampleAt('2025-12-05T18:00:00Z'),
  closedAt: sampleAt('2025-12-05T18:00:00Z'),
  task: 'Score 1,200 variants of uncertain significance in PKD1, PKD2 and COL4A5 for likely effect on protein function. Compare model predictions with published functional assays where they exist, and flag variants where the models disagree.',
  inputs: [
    { name: 'variants_vus_2025-11.csv', rows: 1200 },
    { name: 'assay_reference.csv', rows: 214 },
  ],
  openedAt: sampleAt('2025-12-01T09:00:00Z'),
  activatedAt: sampleAt('2025-12-02T11:20:00Z'),
  fundingClosedAt: sampleAt('2025-12-02T11:20:00Z'),
  plan: {
    publishedAt: sampleAt('2025-12-01T09:00:00Z'),
    lines: [
      planLine('inference', 6000, '210.00'),
      planLine('sequence', 2500, '175.00'),
      planLine('embed', 20000, '40.00'),
    ],
    reserve: usdc('75.00'),
  },
  reserved: usdc('0'),
  remaining: usdc('0'),
  indexedAt: sampleAt('2025-12-05T18:02:00Z'),
  paymentCounts: counts({ matched: 184, expired: 2 }),
  payments: [
    payment(
      kidneyPayer,
      'inference',
      120,
      '4.20',
      'matched',
      sampleAt('2025-12-05T16:48:00Z'),
      '118804211',
      184,
    ),
    payment(
      kidneyPayer,
      'sequence',
      40,
      '2.80',
      'matched',
      sampleAt('2025-12-05T16:31:00Z'),
      '004127730',
      183,
    ),
    payment(
      kidneyPayer,
      'embed',
      1000,
      '2.00',
      'matched',
      sampleAt('2025-12-05T15:57:00Z'),
      '902215604',
      182,
    ),
    payment(
      kidneyPayer,
      'sequence',
      10,
      '0.70',
      'expired',
      sampleAt('2025-12-04T22:10:00Z'),
      '310056118',
      181,
    ),
    payment(
      kidneyPayer,
      'inference',
      200,
      '7.00',
      'matched',
      sampleAt('2025-12-04T21:44:00Z'),
      '771930025',
      180,
    ),
    payment(
      kidneyPayer,
      'inference',
      160,
      '5.60',
      'matched',
      sampleAt('2025-12-04T20:58:00Z'),
      '228410937',
      179,
    ),
    payment(
      kidneyPayer,
      'embed',
      2000,
      '4.00',
      'matched',
      sampleAt('2025-12-04T19:03:00Z'),
      '650091442',
      178,
    ),
    payment(
      kidneyPayer,
      'sequence',
      60,
      '4.20',
      'matched',
      sampleAt('2025-12-04T17:36:00Z'),
      '095577213',
      177,
    ),
  ],
  contributions: [
    { donor: '0.0.4790321', amount: usdc('150.00'), refund: usdc('22.44') },
    { donor: '0.0.4801377', amount: usdc('100.00'), refund: usdc('14.96') },
    { donor: '0.0.4795560', amount: usdc('75.00'), refund: usdc('11.22') },
    { donor: '0.0.4812904', amount: usdc('50.00'), refund: usdc('7.48') },
    { donor: '0.0.4788431', amount: usdc('40.00'), refund: usdc('5.98') },
    {
      donor: SAMPLE_WALLET,
      amount: usdc('20.00'),
      refund: usdc('2.99'),
      txIds: [tx(SAMPLE_WALLET, sampleAt('2025-12-01T15:20:00Z'), '118204551')],
    },
    { donor: '0.0.4797284', amount: usdc('15.00'), refund: usdc('2.24') },
    { donor: '0.0.4810752', amount: usdc('15.00'), refund: usdc('2.24') },
    { donor: '0.0.4791845', amount: usdc('10.00'), refund: usdc('1.50') },
    { donor: '0.0.4815069', amount: usdc('10.00'), refund: usdc('1.50') },
    { donor: '0.0.4799930', amount: usdc('10.00'), refund: usdc('1.50') },
    { donor: '0.0.4808217', amount: usdc('5.00'), refund: usdc('0.75') },
  ],
  refund: {
    state: 'sent',
    amount: usdc('74.80'),
    txId: tx('0.0.4851290', sampleAt('2025-12-05T18:04:00Z'), '004417902'),
    sentAt: sampleAt('2025-12-05T18:04:00Z'),
  },
  report: {
    ...SAMPLE_REPORT,
    title: 'Predicted functional effects for 1,200 variants in PKD1, PKD2 and COL4A5',
    abstract:
      'Models agreed on 1,034 variants. 166 disagreements are listed for wet-lab follow-up. Agreement with published assays: 81% on the 214 reference variants.',
    publishedAt: sampleAt('2025-12-05T18:30:00Z'),
    hcs: { topicId: REPORT_TOPIC, sequence: 57 },
  },
}

export const sahelGrant = {
  id: '0151',
  title: 'Downscaled rainfall projections for the Sahel',
  summary:
    'Compare three models on 40 years of station records, then produce 10 km rainfall projections for 2030 to 2050.',
  field: 'Climate',
  lab: labs.climate,
  status: 'open',
  grantAccount: '0.0.4852210',
  budget: usdc('600.00'),
  raised: usdc('320.00'),
  spent: usdc('0'),
  refunded: usdc('0'),
  donors: 9,
  matchedPayments: 0,
  fundingDeadline: sampleAt('2025-12-08T18:00:00Z'),
  spendingDeadline: sampleAt('2025-12-15T18:00:00Z'),
  closedAt: null,
  task: 'Compare three models on 40 years of rain-gauge records from 212 Sahel stations, pick the best by skill score, and produce 10 km rainfall projections for 2030 to 2050 under two emission scenarios.',
  inputs: [
    { name: 'sahel_stations_1985-2024.csv', rows: 3_104_880 },
    { name: 'cmip6_subset_manifest.csv', rows: 36 },
  ],
  openedAt: sampleAt('2025-12-03T10:00:00Z'),
  activatedAt: null,
  fundingClosedAt: null,
  plan: {
    publishedAt: sampleAt('2025-12-03T10:00:00Z'),
    lines: [
      planLine('inference', 8000, '280.00'),
      planLine('sequence', 2800, '196.00'),
      planLine('embed', 20000, '40.00'),
    ],
    reserve: usdc('84.00'),
  },
  reserved: usdc('0'),
  remaining: usdc('320.00'),
  indexedAt: sampleAt('2025-12-05T18:20:00Z'),
  paymentCounts: counts({}),
  payments: [],
  contributions: [
    { donor: '0.0.4790321', amount: usdc('100.00'), refund: null },
    { donor: '0.0.4812904', amount: usdc('60.00'), refund: null },
    { donor: '0.0.4801377', amount: usdc('50.00'), refund: null },
    { donor: '0.0.4818342', amount: usdc('40.00'), refund: null },
    { donor: '0.0.4795560', amount: usdc('25.00'), refund: null },
    { donor: '0.0.4820117', amount: usdc('20.00'), refund: null },
    { donor: '0.0.4797284', amount: usdc('10.00'), refund: null },
    { donor: '0.0.4815069', amount: usdc('10.00'), refund: null },
    { donor: '0.0.4808217', amount: usdc('5.00'), refund: null },
  ],
  refund: null,
  report: null,
}

const sodiumPayer = labs.materials.account

export const sodiumGrant = {
  id: '0147',
  title: 'Screening solid electrolytes for sodium batteries',
  summary:
    'Rank 3,400 candidate compounds by predicted ionic conductivity and stability, and explain the top 50.',
  field: 'Materials',
  lab: labs.materials,
  status: 'active',
  grantAccount: '0.0.4851877',
  budget: usdc('450.00'),
  raised: usdc('450.00'),
  spent: usdc('212.40'),
  refunded: usdc('0'),
  donors: 7,
  matchedPayments: 94,
  fundingDeadline: sampleAt('2025-12-04T18:00:00Z'),
  spendingDeadline: sampleAt('2025-12-09T18:00:00Z'),
  closedAt: null,
  task: 'Rank 3,400 candidate sodium-ion solid electrolytes by predicted ionic conductivity and electrochemical stability, explain the structural reasons behind the top 50, and list the ones worth synthesising first.',
  inputs: [{ name: 'na_electrolyte_candidates.csv', rows: 3400 }],
  openedAt: sampleAt('2025-12-02T08:00:00Z'),
  activatedAt: sampleAt('2025-12-03T14:05:00Z'),
  fundingClosedAt: sampleAt('2025-12-03T14:05:00Z'),
  plan: {
    publishedAt: sampleAt('2025-12-02T08:00:00Z'),
    lines: [
      planLine('inference', 6800, '238.00'),
      planLine('sequence', 1700, '119.00'),
      planLine('embed', 15000, '30.00'),
    ],
    reserve: usdc('63.00'),
  },
  reserved: usdc('6.30'),
  remaining: usdc('231.30'),
  indexedAt: sampleAt('2025-12-05T18:20:00Z'),
  paymentCounts: counts({ matched: 94, settled: 2, authorised: 1, unmatched: 1 }),
  payments: [
    payment(
      sodiumPayer,
      'inference',
      180,
      '6.30',
      'authorised',
      sampleAt('2025-12-05T18:14:00Z'),
      '220981455',
      98,
    ),
    payment(
      sodiumPayer,
      'sequence',
      30,
      '2.10',
      'settled',
      sampleAt('2025-12-05T18:02:00Z'),
      '510337240',
      97,
    ),
    payment(
      sodiumPayer,
      'inference',
      100,
      '3.50',
      'settled',
      sampleAt('2025-12-05T17:51:00Z'),
      '034889126',
      96,
    ),
    payment(
      sodiumPayer,
      'embed',
      500,
      '1.00',
      'unmatched',
      sampleAt('2025-12-05T17:20:00Z'),
      '667105338',
      95,
    ),
    payment(
      sodiumPayer,
      'inference',
      240,
      '8.40',
      'matched',
      sampleAt('2025-12-05T16:40:00Z'),
      '880412907',
      94,
    ),
    payment(
      sodiumPayer,
      'sequence',
      50,
      '3.50',
      'matched',
      sampleAt('2025-12-05T15:12:00Z'),
      '129963551',
      93,
    ),
  ],
  contributions: [
    { donor: '0.0.4801377', amount: usdc('150.00'), refund: null },
    { donor: '0.0.4790321', amount: usdc('100.00'), refund: null },
    { donor: '0.0.4818342', amount: usdc('80.00'), refund: null },
    { donor: '0.0.4795560', amount: usdc('50.00'), refund: null },
    { donor: '0.0.4788431', amount: usdc('40.00'), refund: null },
    {
      donor: SAMPLE_WALLET,
      amount: usdc('20.00'),
      refund: null,
      txIds: [tx(SAMPLE_WALLET, sampleAt('2025-12-02T08:45:00Z'), '402117390')],
    },
    { donor: '0.0.4791845', amount: usdc('10.00'), refund: null },
  ],
  refund: null,
  report: null,
}

/**
 * Minimal detail derived from a grant's summary fields, for grants without a hand-written
 * response. A grant with matched payments gets its latest few rows, so the page shows a
 * partial list against `paymentCounts.total`, as the indexer pages long lists.
 */
const BRIEF_ROWS = 3

/** Up to three matched payments an hour apart after funding closed, newest first. */
const latestMatched = (payer: string, fundedAt: string, matched: number) =>
  Array.from({ length: Math.min(BRIEF_ROWS, matched) }, (_, i) =>
    payment(
      payer,
      'inference',
      60,
      '2.10',
      'matched',
      new Date(Date.parse(fundedAt) + (i + 1) * 3_600_000).toISOString().replace('.000Z', 'Z'),
      String(100_000_000 + i).padStart(9, '0'),
      matched - Math.min(BRIEF_ROWS, matched) + 1 + i,
    ),
  ).reverse()

const brief = (
  base: {
    id: string
    title: string
    summary: string
    field: string
    lab: { ensName: string; account: string }
    status: 'open' | 'active' | 'closed'
    grantAccount: string
    budget: string
    raised: string
    spent: string
    refunded: string
    donors: number
    matched: number
    funding: string
    spending: string
    closedAt: string | null
  },
  report: { title: string; abstract: string } | null,
) => ({
  id: base.id,
  title: base.title,
  summary: base.summary,
  field: base.field,
  lab: base.lab,
  status: base.status,
  grantAccount: base.grantAccount,
  budget: usdc(base.budget),
  raised: usdc(base.raised),
  spent: usdc(base.spent),
  refunded: usdc(base.refunded),
  donors: base.donors,
  matchedPayments: base.matched,
  fundingDeadline: base.funding,
  spendingDeadline: base.spending,
  closedAt: base.closedAt,
  task: base.summary,
  inputs: [],
  openedAt: sampleAt('2025-11-24T09:00:00Z'),
  activatedAt: base.status === 'open' ? null : base.funding,
  fundingClosedAt: base.status === 'open' ? null : base.funding,
  plan: { publishedAt: sampleAt('2025-11-24T09:00:00Z'), lines: [], reserve: usdc(base.budget) },
  reserved: usdc('0'),
  remaining: usdc(
    base.status === 'open' ? cents(toCents(base.budget) - toCents(base.raised)) : '0',
  ),
  indexedAt: sampleAt('2025-12-05T18:20:00Z'),
  paymentCounts: counts({ matched: base.matched }),
  payments: latestMatched(base.lab.account, base.funding, base.matched),
  contributions: splitAmong(
    base.raised,
    base.donors,
    base.status === 'closed' ? base.refunded : null,
  ),
  refund:
    base.status === 'closed'
      ? { state: 'sent', amount: usdc(base.refunded), txId: null, sentAt: base.closedAt }
      : null,
  report: report && {
    ...SAMPLE_REPORT,
    publishedAt: base.closedAt ?? sampleAt('2025-11-28T12:00:00Z'),
    hcs: { topicId: REPORT_TOPIC, sequence: 51 },
    ...report,
  },
})

const toCents = (text: string) => Math.round(Number(text) * 100)
const cents = (n: number) => (n / 100).toFixed(2)

/** `donors` sample gifts that add up to `raised` (and their refunds to `refunded`), largest first. */
function splitAmong(raised: string, donors: number, refunded: string | null) {
  if (donors <= 0) return []
  const total = toCents(raised)
  const back = refunded === null ? null : toCents(refunded)
  // Shares 1/(i+1) normalised, so the list looks like real giving: a few large gifts, a tail.
  const weights = Array.from({ length: donors }, (_, i) => 1 / (i + 1))
  const sumW = weights.reduce((a, b) => a + b, 0)
  const parts = weights.map((w) => Math.floor((total * w) / sumW))
  parts[0] = (parts[0] ?? 0) + total - parts.reduce((a, b) => a + b, 0)
  return parts.map((part, i) => ({
    donor: `0.0.48${String(30000 + i * 1373 + donors * 17).padStart(5, '0')}`,
    amount: usdc(cents(part)),
    refund: back === null ? null : usdc(cents(Math.floor((back * part) / total))),
  }))
}

export const otherGrants = [
  brief(
    {
      id: '0163',
      title: 'Literature review of cystic kidney models',
      summary:
        'Summarise 900 papers on cell and animal models of polycystic kidney disease and map which variants each model covers.',
      field: 'Genomics',
      lab: labs.genomics,
      status: 'open',
      grantAccount: '0.0.4853512',
      budget: '250.00',
      raised: '120.00',
      spent: '0',
      refunded: '0',
      donors: 4,
      matched: 0,
      funding: sampleAt('2025-12-08T18:00:00Z'),
      spending: sampleAt('2025-12-15T18:00:00Z'),
      closedAt: null,
    },
    null,
  ),
  brief(
    {
      id: '0148',
      title: 'Protein structure screening for antibiotic targets',
      summary:
        'Predict structures for 1,500 essential bacterial proteins and rank binding pockets that no approved antibiotic targets.',
      field: 'Structural biology',
      lab: labs.structure,
      status: 'open',
      grantAccount: '0.0.4853390',
      budget: '400.00',
      raised: '260.00',
      spent: '0',
      refunded: '0',
      donors: 6,
      matched: 0,
      funding: sampleAt('2025-12-09T18:00:00Z'),
      spending: sampleAt('2025-12-16T18:00:00Z'),
      closedAt: null,
    },
    null,
  ),
  brief(
    {
      id: '0153',
      title: 'Sleep spindle detection across public EEG datasets',
      summary:
        'Benchmark four detectors on 600 hours of open EEG recordings and publish per-dataset error rates.',
      field: 'Neuroscience',
      lab: labs.sleep,
      status: 'open',
      grantAccount: '0.0.4852874',
      budget: '400.00',
      raised: '72.00',
      spent: '0',
      refunded: '0',
      donors: 3,
      matched: 0,
      funding: sampleAt('2025-12-10T18:00:00Z'),
      spending: sampleAt('2025-12-17T18:00:00Z'),
      closedAt: null,
    },
    null,
  ),
  brief(
    {
      id: '0149',
      title: 'Coding free-text death certificates to ICD-10',
      summary:
        'Code 25,000 anonymised certificates, compare two models against expert coders and report disagreement by cause.',
      field: 'Public health',
      lab: labs.epi,
      status: 'active',
      grantAccount: '0.0.4852019',
      budget: '300.00',
      raised: '300.00',
      spent: '66.30',
      refunded: '0',
      donors: 5,
      matched: 31,
      funding: sampleAt('2025-12-04T12:00:00Z'),
      spending: sampleAt('2025-12-11T18:00:00Z'),
      closedAt: null,
    },
    null,
  ),
  brief(
    {
      id: '0138',
      title: 'Glacier outline mapping from satellite imagery',
      summary:
        'Traced 2,140 glacier outlines in the Pamir from 2024 imagery and compared them with the 2019 inventory.',
      field: 'Climate',
      lab: labs.cryo,
      status: 'closed',
      grantAccount: '0.0.4850633',
      budget: '300.00',
      raised: '300.00',
      spent: '287.90',
      refunded: '12.10',
      donors: 6,
      matched: 112,
      funding: sampleAt('2025-11-24T18:00:00Z'),
      spending: sampleAt('2025-11-28T18:00:00Z'),
      closedAt: sampleAt('2025-11-28T18:00:00Z'),
    },
    {
      title: 'Glacier outlines in the Pamir, 2024 against 2019',
      abstract: 'Traced 2,140 outlines. Total glacier area fell 3.1% since the 2019 inventory.',
    },
  ),
  brief(
    {
      id: '0156',
      title: 'Antibiotic resistance genes in hospital wastewater',
      summary:
        'Annotate 180 public metagenomes from hospital outflows and track resistance genes across four years.',
      field: 'Public health',
      lab: labs.epi,
      status: 'open',
      grantAccount: '0.0.4853105',
      budget: '350.00',
      raised: '140.00',
      spent: '0',
      refunded: '0',
      donors: 4,
      matched: 0,
      funding: sampleAt('2025-12-12T18:00:00Z'),
      spending: sampleAt('2025-12-19T18:00:00Z'),
      closedAt: null,
    },
    null,
  ),
  brief(
    {
      id: '0131',
      title: 'Perovskite stability under humidity',
      summary:
        'Predicted degradation times for 860 perovskite compositions at 85% humidity and ranked the 40 most stable.',
      field: 'Materials',
      lab: labs.materials,
      status: 'closed',
      grantAccount: '0.0.4849987',
      budget: '250.00',
      raised: '250.00',
      spent: '231.60',
      refunded: '18.40',
      donors: 5,
      matched: 77,
      funding: sampleAt('2025-11-19T18:00:00Z'),
      spending: sampleAt('2025-11-23T18:00:00Z'),
      closedAt: sampleAt('2025-11-23T18:00:00Z'),
    },
    {
      title: 'Humidity stability of 860 perovskite compositions',
      abstract: 'The 40 most stable compositions share a mixed-cation A site.',
    },
  ),
]

/**
 * The canonical sample list: every grant the previews know about, newest activity first.
 * Other features take grant IDs, titles, labs and statuses from here so cross-links agree,
 * and GET /grants/:id answers for every entry (see ./mocks.ts).
 */
export const sampleGrants = [sahelGrant, sodiumGrant, kidneyGrant, ...otherGrants]

export type SampleGrant = (typeof sampleGrants)[number]

/** The GET /grants/:id response for a sample grant, or undefined for an unknown ID. */
export const sampleGrantDetail = (id: string): SampleGrant | undefined =>
  sampleGrants.find((g) => g.id === id)
