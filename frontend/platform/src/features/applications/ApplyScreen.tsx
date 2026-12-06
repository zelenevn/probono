import { type FormEvent, type ReactNode, useCallback, useEffect, useId, useState } from 'react'
import { networkFrom, platformApiConfigured, usePlatformConfig } from '../../integrations/platform'
import { QueryState } from '../../shared/QueryState'
import { formatDay } from '../../shared/time'
import { BusyButton } from '../../shared/ui/BusyButton'
import { Chip } from '../../shared/ui/Chip'
import { Page } from '../../shared/ui/Page'
import { DRAFT_KEY_PREFIX } from '../../shared/wallet/accountData'
import { useWallet } from '../../shared/wallet/WalletProvider'
import a from './Apply.module.css'
import { type ApplicationRecord, applicationErrorText } from './api'
import { suggestLabel, tidyGateway, tidyWebsite } from './autofill'
import { Field } from './Field'
import type { ApplicationRole } from './message'
import { KeyFacts, NextSteps, ProviderChecklist } from './NextSteps'
import { Progress } from './Progress'
import { useApplication, useMyApplications } from './queries'
import { emptyForm, type FieldSpec, ROLES } from './roles'
import s from './Status.module.css'
import { StatusCard } from './StatusCard'
import { SubmitStatus } from './SubmitStatus'
import { rememberedApplications } from './storage'
import { useApplicationFlow } from './useApplicationFlow'
import { useApplicationForm } from './useApplicationForm'
import { useGatewayModels, useNameTaken, useSuggestion } from './useAutofill'
import { usePrefillAccount } from './usePrefillAccount'
import { isValidLabel, MODELS_MAX, validateForm } from './validation'
import { WalletStep } from './WalletStep'

// One application screen for the three roles: connect a Hedera wallet, fill the role's form,
// sign it (HIP-820 hedera_signMessage), send it, then follow its status live until the name is
// issued, and choose how to work next. ROLES (roles.ts) holds what differs between roles.

type ApplyScreenProps = {
  applicant: ApplicationRole
  /** A line under the form's intro, such as the grant a donor just funded. */
  context?: ReactNode
}

/**
 * Another wallet, or none, is another applicant: the screen starts afresh, so nothing of the
 * last account (its application, its name, a sent form) stays on screen after a disconnect.
 */
export function ApplyScreen(props: ApplyScreenProps) {
  const { accountId } = useWallet()
  return <ApplicantScreen key={accountId ?? 'none'} {...props} />
}

function ApplicantScreen({ applicant: role, context }: ApplyScreenProps) {
  const spec = ROLES[role]
  const wallet = useWallet()
  const flow = useApplicationFlow(role)
  const config = usePlatformConfig()
  const parent = networkFrom(config.data).ens[spec.parent]
  const ensName = (label: string) => `${label}.${parent}`
  const fieldOrder = spec.fields.map((f) => f.name)
  const { form, setForm, shown, control, check, formRef, id, discardDraft } = useApplicationForm(
    emptyForm(spec),
    (values) => validateForm(role, values),
    fieldOrder,
    `${DRAFT_KEY_PREFIX}${role}`,
  )
  const setAgent = useCallback(
    (agentAccount: string) => setForm((f) => ({ ...f, agentAccount })),
    [setForm],
  )
  usePrefillAccount(wallet.accountId, form.agentAccount ?? '', setAgent)

  // Suggestions that stop once the applicant types their own value: the name label from the
  // organisation's name or website, and a provider's models from its gateway.
  const setLabel = useCallback((label: string) => setForm((f) => ({ ...f, label })), [setForm])
  const setModels = useCallback((models: string) => setForm((f) => ({ ...f, models })), [setForm])
  useSuggestion(
    suggestLabel(form[NAME_FIELD[role]] ?? '', form.website ?? ''),
    form.label ?? '',
    setLabel,
  )
  const gateway = useGatewayModels(role === 'provider' ? (form.endpoint ?? '') : '')
  useSuggestion(gateway.data?.slice(0, MODELS_MAX).join(', ') ?? '', form.models ?? '', setModels)
  const label = form.label ?? ''
  const taken = useNameTaken(isValidLabel(label) ? ensName(label) : null)
  const tidy = (name: string, value: string) => {
    const next = name === 'endpoint' ? tidyGateway(value) : tidyWebsite(value)
    if (next !== value) setForm((f) => ({ ...f, [name]: next }))
  }
  const notes: FormBits['notes'] = {
    label: taken.data ? 'This name already points to an account. Choose another.' : undefined,
    endpoint:
      role !== 'provider' || !form.endpoint
        ? undefined
        : gateway.isFetching
          ? 'Reading the models your gateway lists…'
          : gateway.data
            ? `Your gateway lists ${gateway.data.length} ${gateway.data.length === 1 ? 'model' : 'models'}.`
            : gateway.isError
              ? 'No model list at this address yet. Check it, or type the models below.'
              : undefined,
  }

  const { preload } = wallet
  useEffect(preload, [preload])

  const connected = wallet.status === 'connected' && wallet.accountId !== null
  const locked = flow.busy || flow.phase === 'submitted'

  const onSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (!connected || locked || !check()) return
    void flow.submit({
      form,
      ensName: ensName(form.label ?? ''),
      agentAccount: form.agentAccount ?? '',
    })
  }

  // Which application the status card follows: the one picked from the list, else the one
  // just sent, else the newest of this role from the server or from this browser.
  const [picked, setPicked] = useState<string | null>(null)
  const mine = useMyApplications(connected ? wallet.accountId : null)
  // Applications sent from this browser by the connected account only.
  const [remembered] = useState(() =>
    connected ? rememberedApplications().filter((app) => app.account === wallet.accountId) : [],
  )
  const justSent = flow.result?.ok ? flow.result.id : null
  useEffect(() => {
    if (justSent) discardDraft()
  }, [justSent, discardDraft])
  const activeId =
    picked ??
    justSent ??
    mine.data?.find((app) => app.role === role)?.id ??
    remembered.find((app) => app.role === role)?.id ??
    null
  const active = useApplication(activeId)

  // What the page leads with: the form, the application under review, or the issued name and
  // how to work with it. Past the form, it stays one click away for another name.
  const app = active.data
  const stage: Stage =
    app?.status === 'name_issued'
      ? 'ready'
      : app?.status === 'submitted' || app?.status === 'approved'
        ? 'review'
        : 'apply'
  const [formOpen, setFormOpen] = useState(false)
  const formInUse = formOpen || flow.busy || flow.phase === 'submitted'
  const showForm = stage === 'apply' || formInUse
  // Until the wallet's applications are read, the stage is unknown: say so instead of flashing
  // the form and then swapping it for the issued name.
  const deciding = !formInUse && picked === null && (mine.isLoading || active.isLoading)

  const submitNote = connected ? null : 'Connect your wallet to submit.'
  const field = (f: FieldSpec) =>
    renderField(f, { form, shown, control, id, ensName, parent, notes, tidy })

  const formSteps = (
    <div className={a.main}>
      {role === 'provider' && stage === 'apply' && <ProviderChecklist />}
      <WalletStep body="You sign the application with your own Hedera account, for example in HashPack, Kabila or Dropp. Probono never holds your keys." />

      <section className="pb-card pb-card--boxed" aria-labelledby={id('apply')}>
        <div className={a.stepHead}>
          <span className={a.step} aria-hidden="true">
            2
          </span>
          <h2 id={id('apply')} className="pb-card__title">
            {spec.formTitle}
          </h2>
        </div>
        <form ref={formRef} className={a.form} noValidate onSubmit={onSubmit}>
          <fieldset className={a.fieldset} disabled={locked}>
            <legend className="pb-visually-hidden">{spec.title}</legend>
            {pairUp(spec.fields).map((group) =>
              group.length === 2 ? (
                <div className={a.grid2} key={group[0]?.name}>
                  {group.map(field)}
                </div>
              ) : (
                group.map(field)
              ),
            )}
            <AgentAccountHelp role={role} />
          </fieldset>
          <div className={a.actions}>
            <BusyButton
              type="submit"
              className="pb-btn pb-btn--primary"
              busy={flow.busy}
              busyLabel={flow.busyLabel}
              disabled={!connected || flow.phase === 'submitted'}
              aria-describedby={submitNote ? id('submit-note') : undefined}
            >
              Sign and submit
            </BusyButton>
            {submitNote && (
              <span className={a.note} id={id('submit-note')} role="status">
                {submitNote}
              </span>
            )}
          </div>
          <SubmitStatus flow={flow} onRetry={flow.reset} />
        </form>
      </section>
    </div>
  )

  const applications = connected && platformApiConfigured() && (
    <MyApplications query={mine} activeId={activeId} onPick={setPicked} />
  )
  const status = activeId && (
    <QueryState query={active}>{(record) => <StatusCard application={record} />}</QueryState>
  )

  return (
    <Page className={a.page}>
      {!deciding && <Progress role={role} connected={connected} status={app?.status ?? null} />}
      {app && stage !== 'apply' ? (
        <StageIntro stage={stage} application={app} />
      ) : (
        <header className={a.intro}>
          <h1 className="pb-title">{spec.title}</h1>
          <p className={a.lede}>{spec.lede(parent)}</p>
          {context}
        </header>
      )}

      {deciding ? (
        <p className="pb-hint" role="status">
          Reading your applications…
        </p>
      ) : stage === 'ready' && app ? (
        <div className={a.cols}>
          <div className={a.main}>
            <NextSteps application={app} walletAccount={wallet.accountId} />
          </div>
          <aside className={a.side} aria-label="About your name">
            <KeyFacts application={app} />
            {/* Every step is done and the facts above link the ENS transaction, so the status
                card would only repeat them; the list shows only when there is more than this. */}
            {(mine.data?.length ?? 0) > 1 && applications}
          </aside>
        </div>
      ) : stage === 'review' ? (
        <div className={a.cols}>
          <div className={a.main}>
            <WhatHappensNext role={role} />
            {status}
          </div>
          <aside className={a.side} aria-label="Your applications">
            {applications}
            {role === 'provider' && <ProviderChecklist collapsed />}
          </aside>
        </div>
      ) : (
        <div className={a.cols}>
          {formSteps}
          <aside className={a.side} aria-label="Your applications">
            {applications}
            {status || <AfterYouApply parent={parent} />}
          </aside>
        </div>
      )}

      {stage !== 'apply' && !deciding && (
        <section className={a.another} aria-labelledby={id('another')}>
          <div className={a.anotherHead}>
            <div>
              <h2 id={id('another')} className="pb-card__title">
                Apply for another name
              </h2>
              {!showForm && (
                <p className={a.small}>
                  One wallet can hold several names, for example one for each lab or project.
                </p>
              )}
            </div>
            {!showForm && (
              <button
                type="button"
                className="pb-btn pb-btn--secondary pb-btn--sm"
                onClick={() => setFormOpen(true)}
              >
                Open the form
              </button>
            )}
          </div>
          {showForm && formSteps}
        </section>
      )}
    </Page>
  )
}

type Stage = 'apply' | 'review' | 'ready'

const ROLE_NOUN: Record<ApplicationRole, string> = {
  lab: 'lab',
  donor: 'donor',
  provider: 'provider',
}

/** The page's opening once an application exists: its name first, then what to do now. */
function StageIntro({ stage, application }: { stage: Stage; application: ApplicationRecord }) {
  const { role, ensName, label, nameIssuedAt } = application
  if (stage !== 'ready') {
    return (
      <header className={a.intro}>
        <p className="pb-eyebrow">Under review</p>
        <h1 className="pb-title">Your application is in</h1>
        <p className={a.name}>{ensName}</p>
        <p className={a.lede}>Next, it is reviewed. Once it is approved, your name is issued.</p>
      </header>
    )
  }
  // The issued name is the headline: the label in full, the parent quieter.
  const parent = label && ensName.startsWith(`${label}.`) ? ensName.slice(label.length) : ''
  return (
    <header className={a.intro}>
      <p className="pb-eyebrow">Name issued{nameIssuedAt ? ` · ${formatDay(nameIssuedAt)}` : ''}</p>
      <h1 className={`pb-title ${a.nameTitle}`}>
        {parent ? (
          <>
            {label}
            <span className={a.parent}>{parent}</span>
          </>
        ) : (
          ensName
        )}
      </h1>
      <p className={a.lede}>
        {role === 'provider'
          ? 'Your provider name is ready. It now appears in the provider directory with the endpoint and models from your application.'
          : `Your ${ROLE_NOUN[role]} name is ready. Pick how to work with it; both ways use the same name.`}
      </p>
    </header>
  )
}

/** While under review: who decides, what changes when they do, and that nothing is needed now. */
function WhatHappensNext({ role }: { role: ApplicationRole }) {
  const headingId = useId()
  return (
    <section className="pb-card pb-card--boxed" aria-labelledby={headingId}>
      <h2 id={headingId} className="pb-card__title">
        What happens next
      </h2>
      <ul className={s.points}>
        <li>
          There is no set time for the review, and nothing more is needed from you until then.
        </li>
        <li>
          This page updates by itself when the application is decided. You can close it and come
          back later with the same wallet.
        </li>
        <li>
          {role === 'provider'
            ? 'Once the name is issued, your gateway is listed in the provider directory and labs can pay it per call. Keep it running.'
            : role === 'lab'
              ? 'Once the name is issued, this page shows how to start: the lab workspace in the browser, or an agent.'
              : 'Once the name is issued, this page shows how to start: funding grants in the browser, or an agent.'}
        </li>
      </ul>
    </section>
  )
}

/** Before the first application: the road ahead, in the same marks as the status timeline. */
function AfterYouApply({ parent }: { parent: string }) {
  const headingId = useId()
  return (
    <section className="pb-card" aria-labelledby={headingId}>
      <h2 id={headingId} className="pb-card__title">
        After you apply
      </h2>
      <ol className={s.timeline}>
        {[
          ['Submitted', 'Signed by your wallet and public from the start.'],
          ['Approved', 'Your application is checked first.'],
          ['Name issued', `Your name under ${parent} points to your account.`],
          ['Start working', 'In the browser or with an agent. This page shows both.'],
        ].map(([title, detail]) => (
          <li key={title} data-state="pending">
            <span className={s.dot} aria-hidden="true" />
            <div className={s.stepBody}>
              <p className={s.stepTitle}>{title}</p>
              <p className={s.stepDetail}>{detail}</p>
            </div>
          </li>
        ))}
      </ol>
    </section>
  )
}

/** Consecutive `pair` fields share a row. */
export function pairUp(fields: FieldSpec[]): FieldSpec[][] {
  const groups: FieldSpec[][] = []
  for (const f of fields) {
    const last = groups.at(-1)
    if (f.pair && last?.length === 1 && last[0]?.pair) last.push(f)
    else groups.push([f])
  }
  return groups
}

/** The field holding the organisation's name, which the name label is suggested from. */
const NAME_FIELD: Record<ApplicationRole, string> = {
  lab: 'labName',
  donor: 'donorName',
  provider: 'providerName',
}

export type FormBits = {
  form: Record<string, string>
  shown: (name: string) => string | undefined
  control: ReturnType<typeof useApplicationForm<Record<string, string>>>['control']
  id: (name: string) => string
  ensName: (label: string) => string
  parent: string
  /** A live line under a field's hint, such as what the gateway answered. */
  notes?: Partial<Record<string, string | undefined>>
  /** Tidies a web address when its field loses focus (adds https://, and /v1 for a gateway). */
  tidy?: (name: string, value: string) => void
}

export function renderField(
  f: FieldSpec,
  { form, shown, control, id, ensName, parent, notes, tidy }: FormBits,
) {
  const note = notes?.[f.name]
  const value = form[f.name] ?? ''
  if (f.kind === 'label') {
    return (
      <Field
        key={f.name}
        id={id(f.name)}
        label={f.label}
        hint={
          <>
            Lowercase letters, digits and hyphens, 3 to 32 characters. Your name:{' '}
            <span className="mono">{ensName(isValidLabel(value) ? value : 'your-label')}</span>
            {note && <strong className={a.fieldNote}>{note}</strong>}
          </>
        }
        error={shown(f.name)}
      >
        <div className="pb-input-group">
          <input
            className="pb-input pb-input--mono"
            autoCapitalize="none"
            autoCorrect="off"
            spellCheck={false}
            placeholder={f.placeholder}
            {...control(f.name, true)}
          />
          <span className="pb-input-affix">.{parent}</span>
        </div>
      </Field>
    )
  }
  const text =
    f.kind === 'account'
      ? 'Format 0.0.123456. Filled in with your wallet account, which is what working in the browser needs.'
      : f.max
        ? `${f.hint ?? ''} ${f.max} characters at most (${value.trim().length} used).`.trim()
        : f.hint
  const hint = note ? (
    <>
      {text} <span aria-live="polite">{note}</span>
    </>
  ) : (
    text
  )
  const hinted = Boolean(text || note)
  return (
    <Field key={f.name} id={id(f.name)} label={f.label} hint={hint} error={shown(f.name)}>
      {f.kind === 'textarea' ? (
        <textarea
          className="pb-input"
          rows={f.max && f.max < 300 ? 3 : 5}
          {...control(f.name, hinted)}
        />
      ) : (
        <input
          className={f.kind === 'account' ? 'pb-input pb-input--mono' : 'pb-input'}
          type={f.kind === 'url' ? 'url' : f.kind === 'email' ? 'email' : 'text'}
          inputMode={f.kind === 'account' ? 'decimal' : f.kind === 'url' ? 'url' : undefined}
          autoComplete={f.autoComplete}
          spellCheck={f.kind === 'account' || f.kind === 'url' ? false : undefined}
          placeholder={f.placeholder}
          {...control(f.name, hinted)}
          onBlur={f.kind === 'url' && tidy ? (e) => tidy(f.name, e.target.value) : undefined}
        />
      )}
    </Field>
  )
}

/** Why the agent account defaults to the wallet, and how to give an agent its own account. */
function AgentAccountHelp({ role }: { role: ApplicationRole }) {
  return (
    <details className={a.disclosure}>
      <summary>Running an agent instead?</summary>
      <p className={a.small}>
        An agent works best from its own account. Start the Probono {role} agent without one and it
        gives you a link: your wallet creates the agent’s account in one transaction, and that page
        applies for the name with the account filled in. The account’s key is 1 of 2, the agent’s or
        your wallet’s, so you can always withdraw the funds or remove the agent’s key.
      </p>
      <p className={a.small}>
        Already made an account for the agent? Enter its ID above instead of your wallet account.
      </p>
    </details>
  )
}

function MyApplications({
  query,
  activeId,
  onPick,
}: {
  query: ReturnType<typeof useMyApplications>
  activeId: string | null
  onPick: (id: string) => void
}) {
  const headingId = useId()
  return (
    <section className="pb-card" aria-labelledby={headingId}>
      <h2 id={headingId} className="pb-card__title">
        Your applications
      </h2>
      {query.isError && query.data === undefined ? (
        <div className="pb-error" role="alert">
          <p>{applicationErrorText(query.error)}</p>
          <button
            type="button"
            className="pb-btn pb-btn--secondary pb-btn--sm"
            onClick={() => query.refetch()}
          >
            Try again
          </button>
        </div>
      ) : (
        <QueryState query={query}>
          {(apps) =>
            apps.length === 0 ? (
              <p className={s.small}>No applications from this wallet yet.</p>
            ) : (
              <ul className={s.appList}>
                {apps.map((app) => (
                  <li
                    key={app.id}
                    className={s.appItem}
                    aria-current={app.id === activeId ? 'true' : undefined}
                  >
                    <span className={s.appName}>{app.ensName}</span>
                    <Chip status={app.status} />
                    {app.id !== activeId && (
                      <button
                        type="button"
                        className="pb-btn pb-btn--ghost pb-btn--sm"
                        onClick={() => onPick(app.id)}
                        aria-label={`Show ${app.ensName}`}
                      >
                        Show
                      </button>
                    )}
                  </li>
                ))}
              </ul>
            )
          }
        </QueryState>
      )}
    </section>
  )
}
