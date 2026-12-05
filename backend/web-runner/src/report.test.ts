import { createHash } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import type { KeptCall } from './call-log.ts'
import type { GrantRecord } from './grant-index.ts'
import { renderCallReport } from './report.ts'

const grant: GrantRecord = {
  grantId: 'grant-0000000000000001',
  accountId: '0.0.9001',
  labAccountId: '0.0.5005',
  labName: 'amr-lab.labs.probono.eth',
  transactionId: '0.0.2-1796388464-000000001',
  openedAt: '2026-12-05T18:00:00.000Z',
}

const answered: KeptCall = {
  callId: 'call-0000000000000001',
  providerName: 'gw.providers.probono.eth',
  model: 'm-1',
  prompt: 'Is <script>alert("x")</script> & \'quoted\' safe?',
  answer: '<img src=x onerror=alert(1)> no',
  amount: '10000',
  transactionId: '0.0.7162784-1796388464-000000001',
  outcome: 'answered',
  receipt: { status: 'matched', sequenceNumber: 3, mismatches: [] },
  createdAt: '2026-12-05T18:01:00.000Z',
}

const unanswered: KeptCall = {
  ...answered,
  callId: 'call-0000000000000002',
  prompt: 'second',
  answer: null,
  amount: '2500',
  transactionId: '0.0.7162784-1796388465-000000002',
  outcome: 'paid_but_no_answer',
  receipt: { status: 'unchecked', sequenceNumber: null, mismatches: [] },
  createdAt: '2026-12-05T18:02:00.000Z',
}

const pending: KeptCall = {
  ...answered,
  callId: 'call-0000000000000003',
  prompt: 'third',
  transactionId: '0.0.7162784-1796388466-000000003',
  receipt: { status: 'pending', sequenceNumber: null, mismatches: [] },
  createdAt: '2026-12-05T18:03:00.000Z',
}

describe('renderCallReport', () => {
  it('gives the same bytes for the same calls', () => {
    const first = renderCallReport(grant, [answered, unanswered])
    const again = renderCallReport({ ...grant }, [{ ...answered }, { ...unanswered }])
    const hash = (text: string) => createHash('sha256').update(text).digest('hex')
    expect(hash(again)).toBe(hash(first))
    expect(renderCallReport(grant, [answered])).not.toBe(first)
  })

  it('escapes everything from a model or a user and carries no script', () => {
    const html = renderCallReport(grant, [answered])
    expect(html).not.toContain('<script')
    expect(html).not.toContain('<img')
    expect(html).toContain(
      '&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt; &amp; &#39;quoted&#39;',
    )
    expect(html).toContain('&lt;img src=x onerror=alert(1)&gt; no')
  })

  it('lists prompts, answers, payments as HashScan links, receipt states and totals', () => {
    const html = renderCallReport(grant, [answered, unanswered])
    expect(html.startsWith('<!DOCTYPE html>')).toBe(true)
    expect(html).toContain('grant-0000000000000001')
    expect(html).toContain('amr-lab.labs.probono.eth')
    expect(html).toContain(
      'href="https://hashscan.io/testnet/transaction/0.0.7162784-1796388464-000000001"',
    )
    expect(html).toContain('0.01 USDC')
    expect(html).toContain('matched')
    expect(html).toContain('paid_but_no_answer')
    expect(html).toContain('2 calls')
    expect(html).toContain('0.0125 USDC')
    expect(html).toContain('1 of 2 receipts matched')
  })

  it('shows a pending receipt and gives the same bytes for the same pending calls', () => {
    const html = renderCallReport(grant, [answered, pending])
    expect(html).toContain('receipt pending')
    expect(renderCallReport({ ...grant }, [{ ...answered }, { ...pending }])).toBe(html)
  })

  it('says so when there are no calls', () => {
    expect(renderCallReport(grant, [])).toContain('No calls were made from this grant here.')
  })

  it('escapes the provider name and the model', () => {
    const html = renderCallReport(grant, [
      {
        ...answered,
        providerName: '<b>gw</b>.providers.probono.eth',
        model: 'm"<script>x</script>',
      },
    ])
    expect(html).toContain('&lt;b&gt;gw&lt;/b&gt;.providers.probono.eth')
    expect(html).toContain('m&quot;&lt;script&gt;x&lt;/script&gt;')
    expect(html).not.toContain('<b>gw')
    expect(html).not.toContain('<script')
  })
})
