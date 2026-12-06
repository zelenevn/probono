import { type KeyboardEvent, type ReactNode, useId, useRef, useState } from 'react'
import { Link } from 'react-router'
import { ExtLink } from '../../shared/ui/ExtLink'
import { RunAgent } from '../agent/RunAgent'
import { isPairedApplication } from '../connect/storage'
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
            paired={isPairedApplication(application.id)}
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

const GATEWAY_README =
  'https://github.com/zelenevn/probono/tree/main/backend/provider-gateway#readme'

/** The directory row and the payments of one provider, by name and by payment account. */
export const providerRowPath = (ensName: string) => `/providers?q=${encodeURIComponent(ensName)}`
export const providerPaymentsPath = (account: string) =>
  `/payments?provider=${encodeURIComponent(account)}`

function ProviderNext({ application }: { application: ApplicationRecord }) {
  const headingId = useId()
  return (
    <section className={`pb-card pb-card--boxed ${s.path}`} aria-labelledby={headingId}>
      <h2 id={headingId} className="pb-card__title">
        You are listed
      </h2>
      <p className={s.small}>
        Labs that pick you pay <span className="mono">{application.agentAccount}</span> per call.
        Keep your gateway running so their calls go through.
      </p>
      <div className={s.linkRow}>
        <Link className="pb-btn pb-btn--primary" to={providerRowPath(application.ensName)}>
          See your directory entry
        </Link>
        <Link
          className="pb-btn pb-btn--secondary"
          to={providerPaymentsPath(application.agentAccount)}
        >
          See your payments
        </Link>
      </div>
    </section>
  )
}

const CHECKLIST: { title: string; detail: ReactNode }[] = [
  {
    title: 'A model server',
    detail: 'Any OpenAI-compatible server on your side, such as Ollama, vLLM or a hosted API.',
  },
  {
    title: 'The provider gateway in front of it',
    detail: (
      <>
        Run <span className="mono">backend/provider-gateway</span> with a price file: a fixed price
        per call for each model. It takes payment over x402 through a facilitator (Blocky402 by
        default) and holds no Hedera key.
      </>
    ),
  },
  {
    title: 'A public HTTPS address',
    detail: (
      <>
        The gateway’s base URL that labs call, ending in <span className="mono">/v1</span>.
      </>
    ),
  },
  {
    title: 'Your models list',
    detail: (
      <>
        The names exactly as the gateway’s <span className="mono">GET /v1/models</span> lists them.
        Only priced models are sold.
      </>
    ),
  },
  {
    title: 'A Hedera account to be paid',
    detail: (
      <>
        The gateway’s <span className="mono">PROVIDER_GATEWAY_PAY_TO</span>. Labs pay in USDC, so
        set the gateway’s asset to testnet USDC (<span className="mono">0.0.429274</span>) and
        associate it with this account.
      </>
    ),
  },
]

/**
 * What a provider needs before applying. Above the form while applying; folded into a
 * disclosure once the application is in.
 */
export function ProviderChecklist({ collapsed = false }: { collapsed?: boolean }) {
  const headingId = useId()
  const list = (
    <>
      <ul className={s.checklist}>
        {CHECKLIST.map((item) => (
          <li key={item.title} className={s.checkItem}>
            <span className={s.checkMark} aria-hidden="true" />
            <span className={s.checkText}>
              <strong>{item.title}</strong>
              <span className={s.small}>{item.detail}</span>
            </span>
          </li>
        ))}
      </ul>
      <p className={s.small}>
        <ExtLink href={GATEWAY_README}>Provider gateway README on GitHub</ExtLink>: setup, settings
        and prices.
      </p>
    </>
  )
  if (collapsed) {
    return (
      <section className="pb-card" aria-labelledby={headingId}>
        <details className={s.checkDisclosure}>
          <summary>
            <h2 id={headingId} className="pb-card__title">
              What a provider runs
            </h2>
          </summary>
          {list}
        </details>
      </section>
    )
  }
  return (
    <section className="pb-card pb-card--boxed" aria-labelledby={headingId}>
      <h2 id={headingId} className="pb-card__title">
        Before you apply
      </h2>
      <p className={s.small}>The application asks for these, so have them ready.</p>
      {list}
    </section>
  )
}
