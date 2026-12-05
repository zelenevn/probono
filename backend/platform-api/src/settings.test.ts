import { config } from '@probono/shared'
import { describe, expect, it } from 'vitest'
import { databaseUrl, loadSettings, SettingsError } from './settings.ts'

const TOKEN = 'admin-token-0123456789abcdef0123456789'
const ORIGIN = 'https://platform.example'

describe('loadSettings', () => {
  it('uses the defaults when only the admin token and the origins are set', () => {
    const settings = loadSettings({ PLATFORM_ADMIN_TOKEN: TOKEN, PLATFORM_ALLOWED_ORIGINS: ORIGIN })
    expect(settings).toMatchObject({
      host: 'localhost',
      port: 8087,
      publicUrl: 'http://localhost:8087',
      signerUrl: 'http://localhost:8081',
      signerPublicUrl: 'http://localhost:8081',
      webRunnerUrl: 'http://localhost:8088',
      allowedOrigins: [ORIGIN],
      adminToken: TOKEN,
      requestTopicId: config.topics.requests.id,
      receiptTopicId: config.topics.receipts.id,
      pluginVersion: '0.5.0',
    })
  })

  it('reads every setting', () => {
    const settings = loadSettings({
      PLATFORM_ADMIN_TOKEN: TOKEN,
      PLATFORM_API_URL: 'http://0.0.0.0:9000',
      PLATFORM_API_PUBLIC_URL: 'https://probono-platform-api.zlnck.dev/',
      POLICY_SIGNER_URL: 'http://policy-signer:8081',
      POLICY_SIGNER_PUBLIC_URL: 'https://probono-signer.zlnck.dev',
      WEB_RUNNER_URL: 'https://probono-web-runner.zlnck.dev',
      PLATFORM_ALLOWED_ORIGINS: 'https://a.example, http://localhost:5173',
      REQUEST_FEED_TOPIC_ID: '0.0.5001',
      RECEIPT_LOG_TOPIC_ID: '0.0.5002',
      PROBONO_PLUGIN_VERSION: '0.6.1',
    })
    expect(settings).toMatchObject({
      host: '0.0.0.0',
      port: 9000,
      publicUrl: 'https://probono-platform-api.zlnck.dev',
      signerUrl: 'http://policy-signer:8081',
      signerPublicUrl: 'https://probono-signer.zlnck.dev',
      webRunnerUrl: 'https://probono-web-runner.zlnck.dev',
      allowedOrigins: ['https://a.example', 'http://localhost:5173'],
      requestTopicId: '0.0.5001',
      receiptTopicId: '0.0.5002',
      pluginVersion: '0.6.1',
    })
  })

  it('refuses a missing or short admin token', () => {
    expect(() => loadSettings({ PLATFORM_ALLOWED_ORIGINS: ORIGIN })).toThrow(SettingsError)
    expect(() =>
      loadSettings({ PLATFORM_ADMIN_TOKEN: 'short', PLATFORM_ALLOWED_ORIGINS: ORIGIN }),
    ).toThrow(/at least 32/)
  })

  it('refuses to start without allowed origins, naming the setting', () => {
    expect(() => loadSettings({ PLATFORM_ADMIN_TOKEN: TOKEN })).toThrow(/PLATFORM_ALLOWED_ORIGINS/)
    expect(() =>
      loadSettings({ PLATFORM_ADMIN_TOKEN: TOKEN, PLATFORM_ALLOWED_ORIGINS: ' , ' }),
    ).toThrow(/PLATFORM_ALLOWED_ORIGINS/)
  })

  it('refuses malformed addresses, origins and topics', () => {
    const base = { PLATFORM_ADMIN_TOKEN: TOKEN, PLATFORM_ALLOWED_ORIGINS: ORIGIN }
    expect(() => loadSettings({ ...base, PLATFORM_API_URL: 'nope' })).toThrow(SettingsError)
    expect(() => loadSettings({ ...base, POLICY_SIGNER_URL: 'ftp://x' })).toThrow(SettingsError)
    expect(() =>
      loadSettings({ ...base, PLATFORM_ALLOWED_ORIGINS: 'https://a.example/path' }),
    ).toThrow(/origin/)
    expect(() => loadSettings({ ...base, REQUEST_FEED_TOPIC_ID: 'topic' })).toThrow(SettingsError)
  })

  it('reads the database URL and refuses to start without one, naming the setting', () => {
    expect(
      databaseUrl({
        PLATFORM_DB_URL: ' postgres://platform_api:p@probono-db-hr40lv:5432/probono ',
      }),
    ).toBe('postgres://platform_api:p@probono-db-hr40lv:5432/probono')
    expect(databaseUrl({ PLATFORM_DB_URL: 'postgresql://localhost/platform' })).toBe(
      'postgresql://localhost/platform',
    )
    expect(() => databaseUrl({})).toThrow(SettingsError)
    expect(() => databaseUrl({})).toThrow(/PLATFORM_DB_URL is not set/)
    expect(() => databaseUrl({ PLATFORM_DB_URL: '  ' })).toThrow(/PLATFORM_DB_URL is not set/)
  })

  it('refuses a database URL that is not a Postgres URL, without repeating it', () => {
    for (const value of ['http://u:secret@db/x', 'secret', 'postgres://u:secret@/x']) {
      const error = (() => {
        try {
          databaseUrl({ PLATFORM_DB_URL: value })
        } catch (caught) {
          return caught as Error
        }
        return null
      })()
      expect(error).toBeInstanceOf(SettingsError)
      expect(error?.message).toMatch(/PLATFORM_DB_URL/)
      expect(error?.message).not.toContain('secret')
    }
  })
})
