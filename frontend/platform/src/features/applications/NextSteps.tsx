import { useId, useState } from 'react'
import { Link } from 'react-router'
import { RunAgent } from '../agent/RunAgent'
import type { ApplicationRecord } from './api'
import { ROLES } from './roles'
import s from './Status.module.css'

const BROWSER_POINTS = {
  lab: [
    'Open a grant and publish its request.',
    'Make the paid model calls once donors fund it.',
    'Publish the report as the result.',
  ],
  donor: [
    'Open a grant that is collecting funds and read its checks.',
    'Press "Fund this grant": your wallet sends USDC straight to the grant account.',
    'Anything left unspent comes back to the same account.',
  ],
} as const

type Path = 'browser' | 'agent'

/** After the name is issued: pick a way to work, then see only that way's steps. */
export function NextSteps({
  application,
  walletAccount,
}: {
  application: ApplicationRecord
  walletAccount: string | null
}) {
  const headingId = useId()
  const [path, setPath] = useState<Path>('browser')

  if (application.role === 'provider') return <ProviderNext application={application} />
  const role = application.role
  const spec = ROLES[role]
  const sameAccount = walletAccount !== null && walletAccount === application.agentAccount

  const option = (value: Path, title: string, text: string) => (
    <button
      type="button"
      className={s.option}
      aria-pressed={path === value}
      onClick={() => setPath(value)}
    >
      <span className={s.optionTitle}>{title}</span>
      <span className={s.optionText}>{text}</span>
    </button>
  )

  return (
    <section className={s.next} aria-labelledby={headingId}>
      <h2 id={headingId} className="pb-card__title">
        How do you want to work?
      </h2>
      <fieldset className={s.choice} aria-labelledby={headingId}>
        {option('browser', 'In the browser', 'On this site. Your wallet confirms every step.')}
        {option('agent', 'With an agent', 'Claude Code works for you from your own machine.')}
      </fieldset>

      {path === 'browser' ? (
        <div className={s.panel}>
          <ul className={s.points}>
            {BROWSER_POINTS[role].map((point) => (
              <li key={point}>{point}</li>
            ))}
          </ul>
          <p className={s.small}>
            {role === 'lab'
              ? 'Your wallet signs the request and the result, and the page says what you sign first. The paid calls go through the web runner: one key per grant that moves only that grant’s money, within the plan and with the policy signer’s approval.'
              : 'Your wallet confirms every payment, and the page says what you sign first.'}
          </p>
          {role === 'lab' && !sameAccount && (
            <p className="pb-notice">
              The browser workspace needs your name to point to the connected wallet’s account.
              {` ${application.ensName}`} points to {application.agentAccount}
              {walletAccount ? `, your wallet is ${walletAccount}` : ''}.
            </p>
          )}
          <p>
            <Link className="pb-btn pb-btn--primary" to={spec.browserPath}>
              {role === 'lab' ? 'Open the lab workspace' : 'Find a grant to fund'}
            </Link>
          </p>
        </div>
      ) : (
        <RunAgent role={role} accountId={application.agentAccount} ensName={application.ensName} />
      )}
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
