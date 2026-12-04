import { Component, type ReactNode } from 'react'
import { Page } from '../shared/ui/Page'

const RELOAD_KEY = 'pb-chunk-reload'

/** A screen's code chunk failed to load: usually a deploy replaced the files this tab knew. */
function isChunkError(error: unknown) {
  const message = error instanceof Error ? error.message : String(error)
  return /dynamically imported module|Importing a module script failed|error loading dynamically imported module|ChunkLoadError/i.test(
    message,
  )
}

type State = { error: unknown }

/**
 * Catches errors from a screen. A failed chunk load reloads the page once (a new deploy usually
 * explains it); anything else, or a second failure, shows a message with a reload button instead
 * of a blank page.
 */
export class ScreenBoundary extends Component<{ children: ReactNode }, State> {
  override state: State = { error: null }

  static getDerivedStateFromError(error: unknown): State {
    return { error }
  }

  override componentDidCatch(error: unknown) {
    if (!isChunkError(error)) return
    try {
      if (sessionStorage.getItem(RELOAD_KEY)) return
      sessionStorage.setItem(RELOAD_KEY, '1')
    } catch {
      return
    }
    window.location.reload()
  }

  override componentDidMount() {
    try {
      sessionStorage.removeItem(RELOAD_KEY)
    } catch {
      // Storage can be blocked; the boundary still shows its message.
    }
  }

  override render() {
    if (this.state.error === null) return this.props.children
    return (
      <Page>
        <h1 className="pb-title">This screen didn't load</h1>
        <p>
          {isChunkError(this.state.error)
            ? 'The site was updated while this tab was open.'
            : 'Something went wrong while showing this screen.'}{' '}
          Reloading usually fixes it.
        </p>
        <p>
          <button
            type="button"
            className="pb-btn pb-btn--primary"
            onClick={() => window.location.reload()}
          >
            Reload
          </button>
        </p>
      </Page>
    )
  }
}
