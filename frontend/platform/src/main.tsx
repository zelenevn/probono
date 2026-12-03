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

/** Unfold the loader into "probono", then let CSS fade it out and remove it. */
function dismissLoader() {
  const loader = document.getElementById('pb-loader')
  if (!loader) return
  loader.removeAttribute('data-folded')
  requestAnimationFrame(() => loader.setAttribute('data-state', 'ready'))
  loader.addEventListener('transitionend', () => loader.remove(), { once: true })
  setTimeout(() => loader.remove(), 3000)
}

const root = document.getElementById('root')
if (!root) throw new Error('Missing #root')

enableMocks().then(() => {
  createRoot(root).render(
    <StrictMode>
      <App />
    </StrictMode>,
  )
  dismissLoader()
})
