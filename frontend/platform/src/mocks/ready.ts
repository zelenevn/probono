import { env } from '../integrations/env'

/**
 * Sample data only when VITE_MOCKS=1. MSW starts in the background as soon as the app boots, so
 * the page renders without waiting for it; only indexer requests wait on this promise. The
 * dynamic import keeps MSW out of the main bundle.
 */
export const mocksReady: Promise<void> = env.mocks
  ? import('./browser').then(({ worker }) =>
      worker.start({ onUnhandledFrame: 'bypass', quiet: true }).then(() => undefined),
    )
  : Promise.resolve()
