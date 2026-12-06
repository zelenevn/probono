import { useQuery } from '@tanstack/react-query'
import { platformApiConfigured } from '../../integrations/platform'
import { Page } from '../../shared/ui/Page'
import { useWallet } from '../../shared/wallet/WalletProvider'
import { ApplyScreen } from '../applications/ApplyScreen'
import { fetchIssuedLabs } from '../workspace/api'
import { WorkspacePage } from '../workspace/WorkspacePage'

/**
 * /lab: one place for a lab. A wallet whose issued lab name points to its own account goes
 * straight to the workspace; any other visitor applies for a name and follows it here.
 */
export function LabPage() {
  const wallet = useWallet()
  const accountId = wallet.status === 'connected' ? wallet.accountId : null
  const enabled = accountId !== null && platformApiConfigured()
  // The same query as the workspace's own lab check, so opening it costs no second read.
  const labs = useQuery({
    queryKey: ['workspace', 'labs', accountId],
    queryFn: ({ signal }) => fetchIssuedLabs(accountId ?? '', signal),
    enabled,
  })

  if (wallet.status === 'connecting' || (enabled && labs.isPending)) {
    return (
      <Page>
        <p className="pb-hint" role="status">
          {wallet.status === 'connecting' ? 'Connecting your wallet…' : 'Looking up your lab…'}
        </p>
      </Page>
    )
  }
  const own = labs.data?.some((l) => l.agentAccount === accountId && l.ensName)
  if (own) return <WorkspacePage />
  return (
    <ApplyScreen
      applicant="lab"
      context={
        accountId ? undefined : (
          <p className="pb-hint">
            Already have a lab name? Connect the wallet it points to and this page opens your
            workspace.
          </p>
        )
      }
    />
  )
}

/** /lab/name: the lab's name, its status and the agent setup, also once the workspace is open. */
export function LabNamePage() {
  return <ApplyScreen applicant="lab" />
}
