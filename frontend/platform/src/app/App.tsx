import { QueryClientProvider } from '@tanstack/react-query'
import { lazy } from 'react'
import { BrowserRouter, Route, Routes } from 'react-router'
import { Layout } from './Layout'
import { NotFoundPage } from './NotFoundPage'
import { queryClient } from './queryClient'

// One chunk per screen, so a visitor downloads only the code of the page they open. viem and
// the ENS stack, for instance, load only with the provider directory.
const GrantListPage = lazy(() =>
  import('../features/grants/GrantListPage').then((m) => ({ default: m.GrantListPage })),
)
const GrantPage = lazy(() =>
  import('../features/grants/GrantPage').then((m) => ({ default: m.GrantPage })),
)
const ProvidersPage = lazy(() =>
  import('../features/providers/ProvidersPage').then((m) => ({ default: m.ProvidersPage })),
)
const PaymentsPage = lazy(() =>
  import('../features/payments/PaymentsPage').then((m) => ({ default: m.PaymentsPage })),
)
const LabPage = lazy(() => import('../features/labs/LabPage').then((m) => ({ default: m.LabPage })))
const LabUsagePage = lazy(() =>
  import('../features/labs/LabUsagePage').then((m) => ({ default: m.LabUsagePage })),
)
const DonorPage = lazy(() =>
  import('../features/donor/DonorPage').then((m) => ({ default: m.DonorPage })),
)
const DecisionPage = lazy(() =>
  import('../features/decisions/DecisionPage').then((m) => ({ default: m.DecisionPage })),
)

export function App() {
  return (
    <QueryClientProvider client={queryClient}>
      <BrowserRouter>
        <Routes>
          <Route element={<Layout />}>
            <Route index element={<GrantListPage />} />
            <Route path="grants/:grantId" element={<GrantPage />} />
            <Route path="payments" element={<PaymentsPage />} />
            <Route path="providers" element={<ProvidersPage />} />
            <Route path="lab" element={<LabPage />} />
            <Route path="labs/:ensName" element={<LabUsagePage />} />
            <Route path="donor" element={<DonorPage />} />
            <Route path="decisions/:decisionId" element={<DecisionPage />} />
            <Route path="*" element={<NotFoundPage />} />
          </Route>
        </Routes>
      </BrowserRouter>
    </QueryClientProvider>
  )
}
