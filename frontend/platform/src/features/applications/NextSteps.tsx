import { useId } from 'react'
import { Link } from 'react-router'
import { RunAgent } from '../agent/RunAgent'
import type { ApplicationRecord } from './api'
import { ROLES } from './roles'
import s from './Status.module.css'

const BROWSER_TEXT = {
  lab: 'Open a grant, publish its request, make paid model calls and publish the report, all from this site. Your wallet signs the request and the result, so they come from your lab’s account. For the paid calls a small service, the web runner, creates and keeps one key per grant: that key moves only that grant’s money, only with the policy signer’s approval and only within the plan.',
  donor:
    'Open a grant that is collecting funds, read its checks and press "Fund this grant". Your wallet sends USDC straight to the grant account; anything left unspent comes back to the same account.',
  provider: '',
} as const

/** After the name is issued: work in the browser or run an agent, side by side. */
export function NextSteps({
  application,
  walletAccount,
}: {
  application: ApplicationRecord
  walletAccount: string | null
}) {
  const headingId = useId()
  const browserId = useId()
  const spec = ROLES[application.role]

  if (application.role === 'provider') return <ProviderNext application={application} />

  const sameAccount = walletAccount !== null && walletAccount === application.agentAccount
  return (
    <section className={s.path} aria-labelledby={headingId}>
      <h2 id={headingId} className="pb-title">
        Your name is ready. Choose how to work
      </h2>
      <p className={s.small}>Both paths work with the same name, and you can mix them.</p>
      <div className={s.paths}>
        <section className={`pb-card ${s.path}`} aria-labelledby={browserId}>
          <h2 id={browserId} className="pb-card__title">
            Work in the browser
          </h2>
          <p className={s.small}>{BROWSER_TEXT[application.role]}</p>
          <p className={s.small}>
            You confirm every signature in your wallet, and the page says what you sign first.
          </p>
          {application.role === 'lab' && !sameAccount && (
            <p className="pb-notice">
              The browser workspace needs your name to point to the connected wallet’s account.
              {` ${application.ensName}`} points to {application.agentAccount}
              {walletAccount ? `, your wallet is ${walletAccount}` : ''}.
            </p>
          )}
          <p>
            <Link className="pb-btn pb-btn--primary" to={spec.browserPath}>
              {application.role === 'lab' ? 'Open the lab workspace' : 'Find a grant to fund'}
            </Link>
          </p>
        </section>
        <RunAgent
          role={application.role}
          accountId={application.agentAccount}
          ensName={application.ensName}
        />
      </div>
    </section>
  )
}

function ProviderNext({ application }: { application: ApplicationRecord }) {
  const headingId = useId()
  return (
    <section className={`pb-card ${s.path}`} aria-labelledby={headingId}>
      <h2 id={headingId} className="pb-card__title">
        Your name is ready
      </h2>
      <p className={s.small}>
        {application.ensName} now appears in the provider directory with the endpoint and models
        from your application. Keep your provider gateway running so labs can buy calls.
      </p>
      <p>
        <Link className="pb-btn pb-btn--primary" to={ROLES.provider.browserPath}>
          See the directory
        </Link>
      </p>
    </section>
  )
}

/** Before approval: what a provider runs. */
export function ProviderGatewayNote() {
  const headingId = useId()
  return (
    <section className="pb-card" aria-labelledby={headingId}>
      <h2 id={headingId} className="pb-card__title">
        What a provider runs
      </h2>
      <p className={s.small}>
        You run the provider gateway from <span className="mono">backend/provider-gateway</span> in
        front of your own OpenAI-compatible model server. It prices each call, takes payment in USDC
        on Hedera through a facilitator and pays the payment account you name here. It holds no
        Hedera key.
      </p>
      <p className={s.small}>
        A reviewer checks your gateway. After approval your name is issued under
        providers.probono.eth and appears in the provider directory, where labs pick providers for
        their grants.
      </p>
    </section>
  )
}
