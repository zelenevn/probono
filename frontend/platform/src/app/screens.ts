import { type ComponentType, lazy } from 'react'
import { queryClient } from './queryClient'

// One chunk per screen, so a visitor downloads only the code of the page they open. viem and
// the ENS stack, for instance, load only with the provider directory.
//
// A screen opened for the first time used to arrive in two jerks: an empty page while its chunk
// loaded, then "Loading…" while its data did. `warmScreen` fetches both ahead of the click: the
// nav calls it when the browser is idle after the first paint, and again on hover or focus.

type Loader<P> = () => Promise<ComponentType<P>>

function screen<P extends object>(load: Loader<P>) {
  let pending: Promise<ComponentType<P>> | undefined
  const preload = () => {
    pending ??= load().catch((error: unknown) => {
      // Forget a failed load so the route can try again (ScreenBoundary handles a stale deploy).
      pending = undefined
      throw error
    })
    return pending
  }
  return Object.assign(
    lazy(() => preload().then((Component) => ({ default: Component }))),
    { preload },
  )
}

export const GrantListPage = screen(() =>
  import('../features/grants/GrantListPage').then((m) => m.GrantListPage),
)
export const GrantPage = screen(() =>
  import('../features/grants/GrantPage').then((m) => m.GrantPage),
)
export const ProvidersPage = screen(() =>
  import('../features/providers/ProvidersPage').then((m) => m.ProvidersPage),
)
export const PaymentsPage = screen(() =>
  import('../features/payments/PaymentsPage').then((m) => m.PaymentsPage),
)
export const LabPage = screen(() => import('../features/labs/LabPage').then((m) => m.LabPage))
export const LabNamePage = screen(() =>
  import('../features/labs/LabPage').then((m) => m.LabNamePage),
)
export const LabUsagePage = screen(() =>
  import('../features/labs/LabUsagePage').then((m) => m.LabUsagePage),
)
export const DonorPage = screen(() =>
  import('../features/donor/DonorPage').then((m) => m.DonorPage),
)
export const AgentsPage = screen(() =>
  import('../features/donor/AgentsPage').then((m) => m.AgentsPage),
)
export const DonorApplyPage = screen(() =>
  import('../features/donor/DonorApplyPage').then((m) => m.DonorApplyPage),
)
export const ProviderApplyPage = screen(() =>
  import('../features/providers/ProviderApplyPage').then((m) => m.ProviderApplyPage),
)
export const WorkspacePage = screen(() =>
  import('../features/workspace/WorkspacePage').then((m) => m.WorkspacePage),
)
export const OwnerPage = screen(() =>
  import('../features/owner/OwnerPage').then((m) => m.OwnerPage),
)
export const ConnectPage = screen(() =>
  import('../features/connect/ConnectPage').then((m) => m.ConnectPage),
)
export const DecisionPage = screen(() =>
  import('../features/decisions/DecisionPage').then((m) => m.DecisionPage),
)

/** The public lists behind the main nav; prefetchQuery skips data that is still fresh. */
const warmData: Record<string, () => Promise<unknown>> = {
  '/': () =>
    import('../features/grants/queries').then((m) => queryClient.prefetchQuery(m.grantsQuery)),
  '/payments': () =>
    Promise.all([
      import('../features/payments/queries').then((m) =>
        queryClient.prefetchQuery(m.paymentsQuery),
      ),
      // The payments page also names each payment's grant.
      import('../features/grants/queries').then((m) => queryClient.prefetchQuery(m.grantsQuery)),
    ]),
  // The lab workspace reads /config before anything else; the rest depends on the wallet.
  '/lab': () =>
    import('../integrations/platform').then((m) =>
      m.platformApiConfigured() ? queryClient.prefetchQuery(m.platformConfigQuery) : undefined,
    ),
  '/providers': () =>
    import('../features/providers/queries').then((m) =>
      queryClient.prefetchQuery(m.providersQuery),
    ),
}

const navScreens: Record<string, { preload: () => Promise<unknown> }> = {
  '/': GrantListPage,
  '/payments': PaymentsPage,
  '/providers': ProvidersPage,
  '/lab': LabPage,
}

/** Loads a nav screen's code and data before it is opened. Failures surface on the real visit. */
export function warmScreen(path: string) {
  navScreens[path]?.preload().catch(() => undefined)
  warmData[path]?.().catch(() => undefined)
}
