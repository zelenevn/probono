import { QueryClientProvider } from '@tanstack/react-query'
import { lazy } from 'react'
import { BrowserRouter, Navigate, Route, Routes } from 'react-router'
import { WalletProvider } from '../shared/wallet/WalletProvider'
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
const LabNamePage = lazy(() =>
  import('../features/labs/LabPage').then((m) => ({ default: m.LabNamePage })),
)
const LabUsagePage = lazy(() =>
  import('../features/labs/LabUsagePage').then((m) => ({ default: m.LabUsagePage })),
)
const DonorPage = lazy(() =>
  import('../features/donor/DonorPage').then((m) => ({ default: m.DonorPage })),
)
const AgentsPage = lazy(() =>
  import('../features/donor/AgentsPage').then((m) => ({ default: m.AgentsPage })),
)
const DonorApplyPage = lazy(() =>
  import('../features/donor/DonorApplyPage').then((m) => ({ default: m.DonorApplyPage })),
)
const ProviderApplyPage = lazy(() =>
  import('../features/providers/ProviderApplyPage').then((m) => ({ default: m.ProviderApplyPage })),
)
const WorkspacePage = lazy(() =>
  import('../features/workspace/WorkspacePage').then((m) => ({ default: m.WorkspacePage })),
)
const OwnerPage = lazy(() =>
  import('../features/owner/OwnerPage').then((m) => ({ default: m.OwnerPage })),
)
const ConnectPage = lazy(() =>
  import('../features/connect/ConnectPage').then((m) => ({ default: m.ConnectPage })),
)
const DecisionPage = lazy(() =>
  import('../features/decisions/DecisionPage').then((m) => ({ default: m.DecisionPage })),
)

export function App() {
  return (
    <QueryClientProvider client={queryClient}>
      {/* The wallet state is global (nav and apply screens); its libraries load on demand. */}
      <WalletProvider>
        <BrowserRouter>
          <Routes>
            <Route element={<Layout />}>
              <Route index element={<GrantListPage />} />
              <Route path="grants/:grantId" element={<GrantPage />} />
              <Route path="payments" element={<PaymentsPage />} />
              <Route path="providers" element={<ProvidersPage />} />
              <Route path="providers/apply" element={<ProviderApplyPage />} />
              <Route path="lab" element={<LabPage />} />
              <Route path="lab/name" element={<LabNamePage />} />
              <Route path="lab/workspace" element={<WorkspacePage />} />
              <Route path="labs/:ensName" element={<LabUsagePage />} />
              <Route path="agents" element={<AgentsPage />} />
              <Route path="donor" element={<DonorPage />} />
              <Route path="donor/apply" element={<DonorApplyPage />} />
              {/* "My contributions" is now part of /donor ("Your giving"); old links land there. */}
              <Route path="donor/contributions" element={<Navigate to="/donor" replace />} />
              <Route path="decisions/:decisionId" element={<DecisionPage />} />
              <Route path="owner" element={<OwnerPage />} />
              <Route path="connect/:code" element={<ConnectPage />} />
              <Route path="*" element={<NotFoundPage />} />
            </Route>
          </Routes>
        </BrowserRouter>
      </WalletProvider>
    </QueryClientProvider>
  )
}
