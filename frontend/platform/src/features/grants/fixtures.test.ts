import { getResponse } from 'msw'
import { describe, expect, it } from 'vitest'
import { env } from '../../integrations/env'
import { grantDetail, grantSummary } from './api'
import { sampleGrants } from './fixtures'
import { percent } from './format'
import { handlers } from './mocks'

async function request(path: string): Promise<Response> {
  const res = await getResponse(handlers, new Request(`${env.indexerUrl}${path}`))
  if (!res) throw new Error(`No mock handler for ${path}`)
  return res
}

describe('grant sample data', () => {
  it.each(sampleGrants.map((g) => [g.id, g] as const))(
    'grant %s matches the draft contract',
    (_, g) => {
      expect(() => grantDetail.parse(g)).not.toThrow()
      expect(() => grantSummary.parse(g)).not.toThrow()
    },
  )

  it.each(sampleGrants.map((g) => [g.id, g] as const))(
    'GET /grants/%s answers with the same grant',
    async (id, g) => {
      const res = await request(`/grants/${id}`)
      expect(res.status).toBe(200)
      const detail = grantDetail.parse(await res.json())
      expect({
        id: detail.id,
        title: detail.title,
        lab: detail.lab,
        status: detail.status,
      }).toEqual({ id: g.id, title: g.title, lab: g.lab, status: g.status })
    },
  )

  it('lists every sample grant and answers 404 for an unknown one', async () => {
    const list = await request('/grants')
    const ids = (await list.json()).map((g: { id: string }) => g.id)
    expect(ids).toEqual(sampleGrants.map((g) => g.id))
    expect((await request('/grants/9999')).status).toBe(404)
  })

  it('never shows an empty payment list for a grant with payments', () => {
    for (const g of sampleGrants) {
      expect(g.payments.length > 0).toBe(g.paymentCounts.total > 0)
      expect(g.payments.length).toBeLessThanOrEqual(g.paymentCounts.total)
    }
  })

  it('adds up for grant 0142', () => {
    const g = grantDetail.parse(sampleGrants.find((x) => x.id === '0142'))
    const planned = g.plan.lines.reduce((a, l) => a + l.subtotal.value, g.plan.reserve.value)
    expect(planned).toBe(g.budget.value)
    expect(g.spent.value + g.refunded.value).toBe(g.raised.value)
    expect(g.contributions.reduce((a, c) => a + c.amount.value, 0n)).toBe(g.raised.value)
    expect(g.contributions.reduce((a, c) => a + (c.refund?.value ?? 0n), 0n)).toBe(g.refunded.value)
  })
})

describe('percent', () => {
  it('computes clamped percentages in tenths', () => {
    expect(percent(425n, 500n)).toBe(85)
    expect(percent(1n, 3n)).toBe(33.3)
    expect(percent(1n, 0n)).toBe(0)
    expect(percent(7n, 5n)).toBe(100)
  })
})
