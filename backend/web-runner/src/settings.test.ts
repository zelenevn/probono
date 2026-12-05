import { describe, expect, it } from 'vitest'
import { loadSettings, SettingsError } from './settings.ts'

const base = { WEB_RUNNER_ALLOWED_ORIGINS: 'https://platform.example, http://localhost:5173' }

function refusal(env: Record<string, string>): string {
  try {
    loadSettings(env)
  } catch (error) {
    if (error instanceof SettingsError) return error.message
    throw error
  }
  return 'accepted'
}

describe('loadSettings', () => {
  it('listens on 8088 by default and reads the allowed origins and their domains', () => {
    const settings = loadSettings(base)
    expect(settings.host).toBe('localhost')
    expect(settings.port).toBe(8088)
    expect(settings.allowedOrigins).toEqual(['https://platform.example', 'http://localhost:5173'])
    expect(settings.allowedDomains).toEqual(['platform.example', 'localhost:5173'])
  })

  it('takes the listen address from WEB_RUNNER_URL', () => {
    const settings = loadSettings({ ...base, WEB_RUNNER_URL: 'http://0.0.0.0:9000' })
    expect([settings.host, settings.port]).toEqual(['0.0.0.0', 9000])
  })

  it('refuses another network, a bad origin and a bad listen address', () => {
    expect(refusal({ ...base, HEDERA_NETWORK: 'mainnet' })).toContain('testnet')
    expect(refusal({ WEB_RUNNER_ALLOWED_ORIGINS: 'platform.example' })).toContain(
      'WEB_RUNNER_ALLOWED_ORIGINS',
    )
    expect(refusal({ WEB_RUNNER_ALLOWED_ORIGINS: 'https://a.example/path' })).toContain(
      'WEB_RUNNER_ALLOWED_ORIGINS',
    )
    expect(refusal({ ...base, WEB_RUNNER_URL: 'nope' })).toContain('WEB_RUNNER_URL')
  })

  it('needs at least one allowed origin', () => {
    expect(refusal({})).toContain('WEB_RUNNER_ALLOWED_ORIGINS')
  })

  it('reads names from ENS unless told to use the stand-in on scratch topics', () => {
    expect(loadSettings(base).names).toEqual({ source: 'ens', rpcUrl: null })
    expect(
      refusal({ ...base, PROBONO_NAME_SOURCE: 'file', PROBONO_NAME_DIRECTORY: 'n.json' }),
    ).toContain('scratch topics')
  })
})
