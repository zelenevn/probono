import '../../styles/tokens.css'
import '../../styles/base.css'
import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { App } from './app/App'
import { env } from './integrations/env'

async function enableMocks() {
  // Sample data only when VITE_MOCKS=1 (local and previews). The import keeps MSW out of
  // production bundles.
  if (!env.mocks) return
  const { worker } = await import('./mocks/browser')
  await worker.start({ onUnhandledFrame: 'bypass' })
}

const root = document.getElementById('root')
if (!root) throw new Error('Missing #root')

enableMocks().then(() => {
  createRoot(root).render(
    <StrictMode>
      <App />
    </StrictMode>,
  )
})
