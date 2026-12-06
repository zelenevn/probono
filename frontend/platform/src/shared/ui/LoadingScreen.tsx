import { Page } from './Page'

/**
 * A screen still gathering what it needs. Screens that read in several steps show this one line
 * until they can show everything, instead of a different half-built layout after each step.
 */
export function LoadingScreen({ children }: { children: string }) {
  return (
    <Page>
      <p className="pb-hint" role="status">
        {children}
      </p>
    </Page>
  )
}
