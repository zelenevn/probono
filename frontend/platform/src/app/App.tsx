import { QueryClientProvider } from '@tanstack/react-query'
import { BrowserRouter, Navigate, Route, Routes } from 'react-router'
import { WalletProvider } from '../shared/wallet/WalletProvider'
import { Layout } from './Layout'
import { NotFoundPage } from './NotFoundPage'
import { queryClient } from './queryClient'
import {
  AgentsPage,
  ConnectPage,
  DecisionPage,
  DonorApplyPage,
  DonorPage,
  GrantListPage,
  GrantPage,
  LabNamePage,
  LabPage,
  LabUsagePage,
  OwnerPage,
  PaymentsPage,
  ProviderApplyPage,
  ProvidersPage,
  WorkspacePage,
} from './screens'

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
