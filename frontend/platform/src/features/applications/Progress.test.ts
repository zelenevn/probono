import { describe, expect, it } from 'vitest'
import { progressStates } from './Progress'

describe('progressStates', () => {
  it('starts at the wallet', () => {
    expect(progressStates(false, null)).toEqual(['now', 'next', 'next', 'next'])
  })
  it('moves to the form once the wallet is connected', () => {
    expect(progressStates(true, null)).toEqual(['done', 'now', 'next', 'next'])
  })
  it('is in review while submitted or approved, even without the wallet', () => {
    expect(progressStates(false, 'submitted')).toEqual(['done', 'done', 'now', 'next'])
    expect(progressStates(true, 'approved')).toEqual(['done', 'done', 'now', 'next'])
  })
  it('marks a rejection on the review step', () => {
    expect(progressStates(true, 'rejected')).toEqual(['done', 'done', 'failed', 'next'])
  })
  it('is all done once the name is issued', () => {
    expect(progressStates(true, 'name_issued')).toEqual(['done', 'done', 'done', 'done'])
  })
})
