import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { App } from './app/App'
import { mocksReady } from './mocks/ready'

/** The first visit in a tab session keeps the breathing planet up for at least this long. */
const FIRST_VISIT_MIN_MS = 2000
const SEEN_KEY = 'pb-loader-seen'

/** True once per tab session. Storage can be blocked (private mode, settings): then every visit counts as a repeat. */
function isFirstVisit(): boolean {
  try {
    if (sessionStorage.getItem(SEEN_KEY)) return false
    sessionStorage.setItem(SEEN_KEY, '1')
    return true
  } catch {
    return false
  }
}

/** Unfold the loader into "probono", then let CSS fade it out and remove it. */
function dismissLoader() {
  const loader = document.getElementById('pb-loader')
  if (!loader) return
  const reduceMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches
  // performance.now() counts from the start of navigation, so time spent loading counts too.
  const wait =
    isFirstVisit() && !reduceMotion ? Math.max(0, FIRST_VISIT_MIN_MS - performance.now()) : 0
  window.setTimeout(() => {
    loader.removeAttribute('data-folded')
    requestAnimationFrame(() => loader.setAttribute('data-state', 'ready'))
    if (reduceMotion) {
      loader.remove()
      return
    }
    // Remove the loader only when its own fade has ended. transitionend bubbles, and the
    // lockup's letters finish their unfold transitions first: listening to those cut the
    // animation short halfway.
    const onEnd = (event: TransitionEvent) => {
      if (event.target !== loader || event.propertyName !== 'opacity') return
      loader.removeEventListener('transitionend', onEnd)
      loader.remove()
    }
    loader.addEventListener('transitionend', onEnd)
    window.setTimeout(() => loader.remove(), 3000)
  }, wait)
}

const root = document.getElementById('root')
if (!root) throw new Error('Missing #root')

// With sample data on (VITE_MOCKS=1), render once MSW is up, so no request can reach the live
// services first; otherwise mocksReady is already resolved.
void mocksReady.then(() => {
  createRoot(root).render(
    <StrictMode>
      <App />
    </StrictMode>,
  )
  dismissLoader()
})
