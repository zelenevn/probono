import { describe, expect, it } from 'vitest'
import { ConfigError, loadConfig } from './config.ts'

const base = { AGENT_ROLE: 'lab', AGENT_DATA_DIR: '/tmp/probono-config-test' }

function failure(url: string): string {
  try {
    loadConfig({ ...base, PROBONO_RESULT_BASE_URL: url })
  } catch (error) {
    return error instanceof ConfigError ? error.message : String(error)
  }
  return 'accepted'
}

describe('PROBONO_RESULT_BASE_URL', () => {
  it('refuses credentials in the URL', () => {
    expect(failure('https://user:secret@reports.example.org/grants')).toBe(
      'PROBONO_RESULT_BASE_URL must not carry credentials',
    )
  })

  it('refuses a query', () => {
    expect(failure('https://reports.example.org/grants?token=1')).toBe(
      'PROBONO_RESULT_BASE_URL must be an http or https URL with no query or fragment',
    )
  })

  it('refuses ftp', () => {
    expect(failure('ftp://reports.example.org/grants')).toBe(
      'PROBONO_RESULT_BASE_URL must be an http or https URL with no query or fragment',
    )
  })

  it('accepts an https base and drops a trailing slash', () => {
    const config = loadConfig({
      ...base,
      PROBONO_RESULT_BASE_URL: 'https://reports.example.org/grants/',
    })
    expect(config.resultBaseUrl).toBe('https://reports.example.org/grants')
  })
})
