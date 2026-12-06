import { resolve } from 'node:path'
import { config } from '@probono/shared'
import { describe, expect, it } from 'vitest'
import { loadSettings, SettingsError } from './settings.ts'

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
      frontendUrl: 'https://platform.probono-lab.app',
      allowedOrigins: [ORIGIN],
      adminToken: TOKEN,
      requestTopicId: config.topics.requests.id,
      receiptTopicId: config.topics.receipts.id,
      pluginVersion: '0.6.0',
    })
    expect(settings.stateDir).toBe(resolve(import.meta.dirname, '..', '.data'))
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
      PLATFORM_STATE_DIR: '/var/lib/platform-api',
      REQUEST_FEED_TOPIC_ID: '0.0.5001',
      RECEIPT_LOG_TOPIC_ID: '0.0.5002',
      PROBONO_PLUGIN_VERSION: '0.6.1',
      PLATFORM_FRONTEND_URL: 'http://localhost:5173/',
    })
    expect(settings).toMatchObject({
      host: '0.0.0.0',
      port: 9000,
      publicUrl: 'https://probono-platform-api.zlnck.dev',
      signerUrl: 'http://policy-signer:8081',
      signerPublicUrl: 'https://probono-signer.zlnck.dev',
      webRunnerUrl: 'https://probono-web-runner.zlnck.dev',
      allowedOrigins: ['https://a.example', 'http://localhost:5173'],
      stateDir: '/var/lib/platform-api',
      requestTopicId: '0.0.5001',
      receiptTopicId: '0.0.5002',
      pluginVersion: '0.6.1',
      frontendUrl: 'http://localhost:5173',
    })
  })

  it('leaves auto-approve off unless PLATFORM_AUTO_APPROVE is 1 or true', () => {
    const base = { PLATFORM_ADMIN_TOKEN: TOKEN, PLATFORM_ALLOWED_ORIGINS: ORIGIN }
    expect(loadSettings(base).autoApprove).toBe(false)
    expect(loadSettings({ ...base, PLATFORM_AUTO_APPROVE: '0' }).autoApprove).toBe(false)
    expect(loadSettings({ ...base, PLATFORM_AUTO_APPROVE: 'no' }).autoApprove).toBe(false)
    expect(loadSettings({ ...base, PLATFORM_AUTO_APPROVE: '1' }).autoApprove).toBe(true)
    expect(loadSettings({ ...base, PLATFORM_AUTO_APPROVE: ' TRUE ' }).autoApprove).toBe(true)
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
    expect(() => loadSettings({ ...base, PLATFORM_FRONTEND_URL: 'nope' })).toThrow(SettingsError)
  })
})
