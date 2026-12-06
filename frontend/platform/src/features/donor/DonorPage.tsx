import { Navigate, useLocation, useSearchParams } from 'react-router'
import { Page } from '../../shared/ui/Page'
import { useWallet } from '../../shared/wallet/WalletProvider'
import s from './DonorPage.module.css'
import { useDonorName } from './donorName'
import { ConnectToGive, YourGiving } from './YourGiving'

/** /donor: the connected wallet's gifts, refunds and donor name. Agent activity is on /agents. */
export function DonorPage() {
  const wallet = useWallet()
  const account = wallet.status === 'connected' ? wallet.accountId : null
  const name = useDonorName(account)
  const [params] = useSearchParams()
  const { hash } = useLocation()

  // Old links: /donor?donor=<name> and /donor#lookup showed an agent's activity here.
  if (params.has('donor') || hash === '#lookup') {
    return <Navigate to={{ pathname: '/agents', search: params.toString() }} replace />
  }

  return (
    <Page>
      <header className={s.header}>
        <h1 className="pb-title">Your giving</h1>
        <p className={s.lede}>
          {account
            ? 'What this wallet gave to research grants, what came back, and your donor name.'
            : 'Fund research grants straight from your Hedera wallet. Every gift is public, and unused money comes back to you.'}
        </p>
      </header>
      {account ? <YourGiving account={account} name={name} /> : <ConnectToGive />}
    </Page>
  )
}
