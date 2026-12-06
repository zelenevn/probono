import { describe, expect, it } from 'vitest'
import type { ApplicationSummary } from '../applications/api'
import { donorApplyPath, donorNameOf } from './donorName'

const app = (
  id: string,
  role: ApplicationSummary['role'],
  status: ApplicationSummary['status'],
): ApplicationSummary => ({
  id,
  role,
  status,
  ensName: `${id}.${role}s.probono.eth`,
  submittedAt: '2026-12-04T09:12:00Z',
})

describe('donor name state', () => {
  it('is none without donor applications', () => {
    expect(donorNameOf([])).toEqual({ state: 'none', rejected: null })
    expect(donorNameOf([app('lab', 'lab', 'name_issued')]).state).toBe('none')
  })

  it('is under review while a donor application is submitted or approved', () => {
    const pending = app('north', 'donor', 'approved')
    expect(donorNameOf([pending, app('old', 'donor', 'rejected')])).toEqual({
      state: 'review',
      application: pending,
    })
  })

  it('prefers an issued name over a newer application under review', () => {
    const issued = app('north', 'donor', 'name_issued')
    expect(donorNameOf([app('south', 'donor', 'submitted'), issued])).toEqual({
      state: 'issued',
      application: issued,
    })
  })

  it('keeps a rejected application so the page can say so', () => {
    const rejected = app('rude', 'donor', 'rejected')
    expect(donorNameOf([rejected])).toEqual({ state: 'none', rejected })
  })

  it('links the apply page to the funded grant', () => {
    expect(donorApplyPath('0151')).toBe('/donor/apply?from=grant&grant=0151')
    expect(donorApplyPath()).toBe('/donor/apply')
  })
})
