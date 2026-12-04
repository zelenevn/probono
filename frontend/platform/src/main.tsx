import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { App } from './app/App'
import './mocks/ready'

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

// Render right away. With sample data on, MSW starts in parallel (mocks/ready.ts) and indexer
// requests wait for it.
createRoot(root).render(
  <StrictMode>
    <App />
  </StrictMode>,
)
dismissLoader()
