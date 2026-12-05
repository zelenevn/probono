import { type KeyboardEvent, useId, useRef, useState } from 'react'
import { Link } from 'react-router'
import { ExtLink } from '../../shared/ui/ExtLink'
import { RunAgent } from '../agent/RunAgent'
import type { ApplicationRecord } from './api'
import { ROLES } from './roles'
import s from './Status.module.css'
import { ensTransactionHash, etherscanTransaction } from './StatusCard'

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
const PATHS: { value: Path; label: string }[] = [
  { value: 'browser', label: 'In the browser' },
  { value: 'agent', label: 'With an agent' },
]

/** After the name is issued: two tabs, one per way to work, with only that way's steps. */
export function NextSteps({
  application,
  walletAccount,
}: {
  application: ApplicationRecord
  walletAccount: string | null
}) {
  const baseId = useId()
  const [path, setPath] = useState<Path>('browser')
  const tabs = useRef<(HTMLButtonElement | null)[]>([])

  if (application.role === 'provider') return <ProviderNext application={application} />
  const role = application.role
  const spec = ROLES[role]
  const sameAccount = walletAccount !== null && walletAccount === application.agentAccount
  const tabId = (p: Path) => `${baseId}-tab-${p}`
  const panelId = `${baseId}-panel`

  // Arrow keys, Home and End move between the tabs and select them (WAI-ARIA tabs pattern).
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const index = PATHS.findIndex((p) => p.value === path)
    const next =
      event.key === 'ArrowRight'
        ? (index + 1) % PATHS.length
        : event.key === 'ArrowLeft'
          ? (index - 1 + PATHS.length) % PATHS.length
          : event.key === 'Home'
            ? 0
            : event.key === 'End'
              ? PATHS.length - 1
              : null
    if (next === null) return
    event.preventDefault()
    const target = PATHS[next]
    if (!target) return
    setPath(target.value)
    tabs.current[next]?.focus()
  }

  return (
    <section className={s.next} aria-label="How to work with your name">
      <div className={s.tabs} role="tablist" aria-label="How to work" onKeyDown={onKeyDown}>
        {PATHS.map((p, i) => (
          <button
            key={p.value}
            ref={(el) => {
              tabs.current[i] = el
            }}
            type="button"
            role="tab"
            id={tabId(p.value)}
            className={s.tab}
            aria-selected={path === p.value}
            aria-controls={panelId}
            tabIndex={path === p.value ? 0 : -1}
            onClick={() => setPath(p.value)}
          >
            {p.label}
          </button>
        ))}
      </div>

      <div className={s.panel} role="tabpanel" id={panelId} aria-labelledby={tabId(path)}>
        {path === 'browser' ? (
          <>
            <p className={s.small}>
              {role === 'lab'
                ? 'Work on this site with your wallet. It confirms every step, and the page says what you sign first.'
                : 'Give from this site with your wallet. It confirms every payment, and the page says what you sign first.'}
            </p>
            <ul className={s.points}>
              {BROWSER_POINTS[role].map((point) => (
                <li key={point}>{point}</li>
              ))}
            </ul>
            {role === 'lab' && (
              <p className={s.small}>
                The paid calls go through the web runner: one key per grant that moves only that
                grant’s money, within the plan and with the policy signer’s approval.
              </p>
            )}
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
          </>
        ) : (
          <RunAgent
            role={role}
            accountId={application.agentAccount}
            ensName={application.ensName}
          />
        )}
      </div>
    </section>
  )
}

/** Beside the tabs: the few things worth knowing whichever way is picked. */
export function KeyFacts({ application }: { application: ApplicationRecord }) {
  const headingId = useId()
  if (application.role === 'provider') return null
  const tx = ensTransactionHash(application.ensTransaction)
  return (
    <section className={s.facts} aria-labelledby={headingId}>
      <h2 id={headingId} className="pb-visually-hidden">
        Good to know
      </h2>
      <dl className={s.factList}>
        <div>
          <dt>Your key stays with you</dt>
          <dd>
            The wallet and the agent sign on your side. The platform only knows the account ID.
          </dd>
        </div>
        <div>
          <dt>Change agent settings later</dt>
          <dd>
            <span className="mono">/plugin configure probono@probono</span>
          </dd>
        </div>
        <div>
          <dt>Mix both ways</dt>
          <dd>Both act for {application.ensName}, so you can switch whenever you like.</dd>
        </div>
        {tx && (
          <div>
            <dt>On-chain proof</dt>
            <dd>
              <ExtLink href={etherscanTransaction(tx)}>
                ENS transaction on Sepolia Etherscan
              </ExtLink>
            </dd>
          </div>
        )}
      </dl>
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
