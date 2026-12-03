import { QueryClientProvider } from '@tanstack/react-query'
import { BrowserRouter, Route, Routes } from 'react-router'
import { DecisionPage } from '../features/decisions/DecisionPage'
import { DonorPage } from '../features/donor/DonorPage'
import { GrantListPage } from '../features/grants/GrantListPage'
import { GrantPage } from '../features/grants/GrantPage'
import { LabPage } from '../features/labs/LabPage'
import { LabUsagePage } from '../features/labs/LabUsagePage'
import { ProvidersPage } from '../features/providers/ProvidersPage'
import { Layout } from './Layout'
import { NotFoundPage } from './NotFoundPage'
import { queryClient } from './queryClient'

export function App() {
  return (
    <QueryClientProvider client={queryClient}>
      <BrowserRouter>
        <Routes>
          <Route element={<Layout />}>
            <Route index element={<GrantListPage />} />
            <Route path="grants/:grantId" element={<GrantPage />} />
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
