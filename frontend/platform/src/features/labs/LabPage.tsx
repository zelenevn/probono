import { useQuery } from '@tanstack/react-query'
import { platformApiConfigured, usePlatformConfig } from '../../integrations/platform'
import { LoadingScreen } from '../../shared/ui/LoadingScreen'
import { useWallet } from '../../shared/wallet/WalletProvider'
import { ApplyScreen } from '../applications/ApplyScreen'
import { fetchIssuedLabs } from '../workspace/api'
import { OPENING_LAB, WorkspacePage } from '../workspace/WorkspacePage'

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

  // The workspace needs /config too: read it alongside the lab lookup, not after it.
  usePlatformConfig()

  if (wallet.status === 'connecting') return <LoadingScreen>Connecting your wallet…</LoadingScreen>
  if (enabled && labs.isPending) return <LoadingScreen>{OPENING_LAB}</LoadingScreen>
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
