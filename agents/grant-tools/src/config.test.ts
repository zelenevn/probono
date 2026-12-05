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

describe('PROBONO_PLATFORM_API_URL', () => {
  it('is unset by default, so uploads are off', () => {
    expect(loadConfig(base).platformUrl).toBeNull()
  })

  it('keeps an http or https address without its trailing slash', () => {
    const config = loadConfig({ ...base, PROBONO_PLATFORM_API_URL: 'https://platform.example/' })
    expect(config.platformUrl).toBe('https://platform.example')
  })

  it.each([
    ['not a URL', 'platform'],
    ['another scheme', 'ftp://platform.example'],
    ['credentials', 'https://user:pass@platform.example'],
  ])('stops the server at start for an address that is %s', (_name, url) => {
    expect(() => loadConfig({ ...base, PROBONO_PLATFORM_API_URL: url })).toThrow(
      /PROBONO_PLATFORM_API_URL/,
    )
  })
})
