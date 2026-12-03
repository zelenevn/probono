import { type ChangeEvent, type FormEvent, type ReactNode, useId, useRef, useState } from 'react'
import { env } from '../../integrations/env'
import { HashId } from '../../shared/ui/HashId'
import { Page } from '../../shared/ui/Page'
import { ApplicationStatusCard } from './ApplicationStatusCard'
import type { LabApplication } from './api'
import { SAMPLE_OWNER_ACCOUNT, sampleApplication, samplePluginNetwork } from './fixtures'
import s from './Lab.module.css'
import { PluginSettings } from './PluginSettings'
import {
  type ApplicationForm,
  DESCRIPTION_MAX,
  type FieldErrors,
  isValidLabel,
  LAB_PARENT,
  labEnsName,
  validateApplication,
} from './validation'

// Lab sign-in (Hedera wallet) and applications are stretch work pending team approval;
// the Worker answers 501 for /api/auth/* and /api/applications. Outside previews the
// buttons stay disabled. With VITE_MOCKS=1 the flow is walkable: a fake wallet connects
// and submitting shows the issued state from fixtures. No wallet library is loaded.

const EMPTY: ApplicationForm = {
  labName: '',
  website: '',
  email: '',
  label: '',
  agentAccount: '',
  description: '',
}

const FIELD_ORDER: (keyof ApplicationForm)[] = [
  'labName',
  'website',
  'email',
  'label',
  'agentAccount',
  'description',
]

const SOON = 'Wallet sign-in opens soon.'

const WalletIcon = () => (
  <svg viewBox="0 0 18 18" aria-hidden="true">
    <rect
      x="2"
      y="4.5"
      width="14"
      height="10"
      rx="2"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
    />
    <path
      d="M12 9.5h2M4.5 4.5l7-2.5"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
    />
  </svg>
)

const ErrorIcon = () => (
  <svg viewBox="0 0 16 16" aria-hidden="true">
    <circle cx="8" cy="8" r="7" fill="currentColor" />
    <path
      d="M8 4.5v4.2M8 11.2v.1"
      fill="none"
      stroke="var(--color-surface)"
      strokeWidth="1.8"
      strokeLinecap="round"
    />
  </svg>
)

const describedBy = (controlId: string, error: string | undefined, hinted: boolean) =>
  [hinted ? `${controlId}-hint` : null, error ? `${controlId}-error` : null]
    .filter(Boolean)
    .join(' ') || undefined

/** Label, hint and error around one native control whose id is `id`. */
function Field({
  id,
  label,
  hint,
  error,
  children,
}: {
  id: string
  label: string
  hint?: ReactNode
  error: string | undefined
  children: ReactNode
}) {
  return (
    <div className="pb-field">
      <label className="pb-label" htmlFor={id}>
        {label}
      </label>
      {children}
      {hint && (
        <p className="pb-hint" id={`${id}-hint`}>
          {hint}
        </p>
      )}
      {error && (
        <p className="pb-error" id={`${id}-error`}>
          <ErrorIcon />
          {error}
        </p>
      )}
    </div>
  )
}

export function LabPage() {
  const [account, setAccount] = useState<string | null>(null)
  const [form, setForm] = useState<ApplicationForm>(EMPTY)
  const [submitAttempted, setSubmitAttempted] = useState(false)
  const [application, setApplication] = useState<LabApplication | null>(null)
  const formRef = useRef<HTMLFormElement>(null)
  const uid = useId()
  const id = (name: string) => `${uid}-${name}`

  const errors: FieldErrors = validateApplication(form)
  const shown = (name: keyof ApplicationForm) =>
    submitAttempted && errors[name] ? errors[name] : undefined

  const canConnect = env.mocks && !account
  const canSubmit = env.mocks && account !== null && application === null

  /** Props for a native control: id, value, change handler and ARIA state. `hinted` when its Field has a hint. */
  const control = (name: keyof ApplicationForm, hinted = false) => ({
    id: id(name),
    value: form[name],
    'aria-invalid': Boolean(shown(name)),
    'aria-describedby': describedBy(id(name), shown(name), hinted),
    onChange: (e: ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) =>
      setForm((f) => ({ ...f, [name]: e.target.value })),
  })

  const onSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (!canSubmit || !account) return
    setSubmitAttempted(true)
    const firstInvalid = FIELD_ORDER.find((name) => errors[name])
    if (firstInvalid) {
      formRef.current?.querySelector<HTMLElement>(`#${CSS.escape(id(firstInvalid))}`)?.focus()
      return
    }
    // Sample review: the fixture's timeline, with what the user typed.
    setApplication({
      ...sampleApplication,
      labName: form.labName.trim(),
      website: form.website.trim(),
      label: form.label,
      ensName: labEnsName(form.label),
      agentAccount: form.agentAccount.trim(),
      ownerAccount: account,
      description: form.description.trim(),
    })
  }

  const shownApplication = application ?? sampleApplication
  const submitNote = !env.mocks
    ? SOON
    : application
      ? 'Submitted. In this preview the review completes at once.'
      : account
        ? null
        : 'Connect your wallet to submit.'

  return (
    <Page className={s.page}>
      <header className={s.intro}>
        <h1 className="pb-title">Apply as a lab</h1>
        <p className={s.lede}>
          Get a name under {LAB_PARENT} so donors can fund your compute. Your application and its
          review are public.
        </p>
      </header>

      <div className={s.cols}>
        <div className={s.main}>
          <p className="pb-eyebrow">{application ? 'Your application' : 'Before submitting'}</p>

          <section className="pb-card" aria-labelledby={id('wallet')}>
            <div className={s.stepHead}>
              <span className={s.step} aria-hidden="true">
                1
              </span>
              <h2 id={id('wallet')} className="pb-card__title">
                Connect your Hedera wallet
              </h2>
            </div>
            <p className={s.body}>
              You sign the application with your lab's Hedera account. Probono never holds your
              keys.
            </p>
            {account ? (
              <p className={s.connected} role="status">
                Connected as <HashId value={account} label="connected account ID" />
              </p>
            ) : (
              <div className={s.actions}>
                <button
                  type="button"
                  className="pb-btn pb-btn--primary"
                  disabled={!canConnect}
                  aria-describedby={env.mocks ? undefined : id('soon')}
                  onClick={() => setAccount(SAMPLE_OWNER_ACCOUNT)}
                >
                  <WalletIcon />
                  Connect HashPack
                </button>
                <a
                  className={`pb-ext ${s.small}`}
                  href="https://www.hashpack.app/"
                  target="_blank"
                  rel="noreferrer"
                >
                  Get HashPack
                </a>
                {!env.mocks && (
                  <span className={s.note} id={id('soon')}>
                    {SOON}
                  </span>
                )}
              </div>
            )}
          </section>

          <section className="pb-card pb-card--boxed" aria-labelledby={id('apply')}>
            <div className={s.stepHead}>
              <span className={s.step} aria-hidden="true">
                2
              </span>
              <h2 id={id('apply')} className="pb-card__title">
                Tell us about your lab
              </h2>
            </div>
            <form ref={formRef} className={s.form} noValidate onSubmit={onSubmit}>
              <fieldset className={s.fieldset} disabled={application !== null}>
                <legend className="pb-visually-hidden">Lab application</legend>
                <div className={s.grid2}>
                  <Field id={id('labName')} label="Lab name" error={shown('labName')}>
                    <input
                      className="pb-input"
                      autoComplete="organization"
                      placeholder="Halvorsen Genomics Lab"
                      {...control('labName')}
                    />
                  </Field>
                  <Field id={id('website')} label="Website" error={shown('website')}>
                    <input
                      className="pb-input"
                      type="url"
                      inputMode="url"
                      autoComplete="url"
                      placeholder="https://your-lab.org"
                      {...control('website')}
                    />
                  </Field>
                </div>
                <Field
                  id={id('email')}
                  label="Contact email"
                  hint="Only reviewers see this. We write to you about your application."
                  error={shown('email')}
                >
                  <input
                    className="pb-input"
                    type="email"
                    autoComplete="email"
                    placeholder="compute@your-lab.org"
                    {...control('email', true)}
                  />
                </Field>
                <Field
                  id={id('label')}
                  label="Requested name"
                  hint={
                    <>
                      Lowercase letters, digits and hyphens, 3 to 32 characters. Your name:{' '}
                      <span className="mono">
                        {labEnsName(isValidLabel(form.label) ? form.label : 'your-label')}
                      </span>
                    </>
                  }
                  error={shown('label')}
                >
                  <div className="pb-input-group">
                    <input
                      className="pb-input pb-input--mono"
                      autoCapitalize="none"
                      autoCorrect="off"
                      spellCheck={false}
                      placeholder="genomics-lab"
                      {...control('label', true)}
                    />
                    <span className="pb-input-affix">.{LAB_PARENT}</span>
                  </div>
                </Field>
                <Field
                  id={id('agentAccount')}
                  label="Agent account ID"
                  hint="The Hedera account your research agent pays providers from. Format 0.0.123456."
                  error={shown('agentAccount')}
                >
                  <input
                    className="pb-input pb-input--mono"
                    inputMode="decimal"
                    spellCheck={false}
                    placeholder="0.0.4823117"
                    {...control('agentAccount', true)}
                  />
                </Field>
                <Field
                  id={id('description')}
                  label="Research description"
                  hint={`Shown on your public lab page. ${DESCRIPTION_MAX} characters at most (${form.description.trim().length} used).`}
                  error={shown('description')}
                >
                  <textarea className="pb-input" rows={5} {...control('description', true)} />
                </Field>
              </fieldset>
              <div className={s.actions}>
                <button
                  type="submit"
                  className="pb-btn pb-btn--primary"
                  disabled={!canSubmit}
                  aria-describedby={submitNote ? id('submit-note') : undefined}
                >
                  Submit application
                </button>
                {submitNote && (
                  <span className={s.note} id={id('submit-note')} role="status">
                    {submitNote}
                  </span>
                )}
              </div>
            </form>
          </section>
        </div>

        {env.mocks ? (
          <aside className={s.side} aria-label={application ? 'Your application' : 'Example'}>
            <p className={`pb-eyebrow ${s.sideHead}`}>
              {application ? 'After the name is issued' : 'Example: after the name is issued'}
              <span className="pb-sample">Sample data</span>
            </p>
            <ApplicationStatusCard application={shownApplication} />
            {shownApplication.status === 'name_issued' && (
              <PluginSettings
                application={shownApplication}
                network={samplePluginNetwork}
                indexerUrl={env.indexerUrl}
              />
            )}
          </aside>
        ) : (
          <aside className={s.side} aria-labelledby={id('after')}>
            <p className="pb-eyebrow">After the name is issued</p>
            <section className="pb-card">
              <h2 id={id('after')} className="pb-card__title">
                What your lab receives
              </h2>
              <p className={s.small}>
                A reviewer checks your application and issues your name under {LAB_PARENT}. The name
                points to your agent's Hedera account.
              </p>
              <p className={s.small}>
                This page then shows the plugin settings for your agent: your lab name, your agent
                account, the Hedera network and topic IDs, and the indexer address. They contain no
                keys. Your agent key stays on your machine.
              </p>
            </section>
          </aside>
        )}
      </div>
    </Page>
  )
}
