import { type FormEvent, useCallback, useEffect, useId, useState } from 'react'
import { networkFrom, platformApiConfigured, usePlatformConfig } from '../../integrations/platform'
import { QueryState } from '../../shared/QueryState'
import { Chip } from '../../shared/ui/Chip'
import { Page } from '../../shared/ui/Page'
import { useWallet } from '../../shared/wallet/WalletProvider'
import a from './Apply.module.css'
import { applicationErrorText } from './api'
import { Field } from './Field'
import type { ApplicationRole } from './message'
import { NextSteps, ProviderGatewayNote } from './NextSteps'
import { useApplication, useMyApplications } from './queries'
import { emptyForm, type FieldSpec, ROLES } from './roles'
import s from './Status.module.css'
import { StatusCard } from './StatusCard'
import { SubmitStatus } from './SubmitStatus'
import { rememberedApplications } from './storage'
import { useApplicationFlow } from './useApplicationFlow'
import { useApplicationForm } from './useApplicationForm'
import { usePrefillAccount } from './usePrefillAccount'
import { isValidLabel, validateForm } from './validation'
import { WalletStep } from './WalletStep'

// One application screen for the three roles: connect a Hedera wallet, fill the role's form,
// sign it (HIP-820 hedera_signMessage), send it, then follow its status live until the name is
// issued, and choose how to work next. ROLES (roles.ts) holds what differs between roles.

export function ApplyScreen({ applicant: role }: { applicant: ApplicationRole }) {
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
    `probono.apply.${role}`,
  )
  const setAgent = useCallback(
    (agentAccount: string) => setForm((f) => ({ ...f, agentAccount })),
    [setForm],
  )
  usePrefillAccount(wallet.accountId, form.agentAccount ?? '', setAgent)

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
  const [remembered] = useState(rememberedApplications)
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

  const submitNote = connected ? null : 'Connect your wallet to submit.'
  const field = (f: FieldSpec) => renderField(f, { form, shown, control, id, ensName, parent })

  return (
    <Page className={a.page}>
      <header className={a.intro}>
        <h1 className="pb-title">{spec.title}</h1>
        <p className={a.lede}>{spec.lede(parent)}</p>
      </header>

      <div className={a.cols}>
        <div className={a.main}>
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
                <button
                  type="submit"
                  className="pb-btn pb-btn--primary"
                  disabled={!connected || locked}
                  aria-busy={flow.busy || undefined}
                  aria-describedby={submitNote ? id('submit-note') : undefined}
                >
                  Sign and submit
                </button>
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

        <aside className={a.side} aria-label="Your applications">
          {connected && platformApiConfigured() && (
            <MyApplications query={mine} activeId={activeId} onPick={setPicked} />
          )}
          {activeId ? (
            <QueryState query={active}>{(app) => <StatusCard application={app} />}</QueryState>
          ) : (
            <section className="pb-card">
              <h2 className="pb-card__title">After you apply</h2>
              <p className={a.small}>
                A reviewer checks your application and issues your name under {parent}. This page
                follows the status and, once the name exists, shows how to work with it: in the
                browser or with an agent.
              </p>
            </section>
          )}
          {role === 'provider' && <ProviderGatewayNote />}
        </aside>
      </div>

      {active.data?.status === 'name_issued' && (
        <NextSteps application={active.data} walletAccount={wallet.accountId} />
      )}
    </Page>
  )
}

/** Consecutive `pair` fields share a row. */
function pairUp(fields: FieldSpec[]): FieldSpec[][] {
  const groups: FieldSpec[][] = []
  for (const f of fields) {
    const last = groups.at(-1)
    if (f.pair && last?.length === 1 && last[0]?.pair) last.push(f)
    else groups.push([f])
  }
  return groups
}

type FormBits = {
  form: Record<string, string>
  shown: (name: string) => string | undefined
  control: ReturnType<typeof useApplicationForm<Record<string, string>>>['control']
  id: (name: string) => string
  ensName: (label: string) => string
  parent: string
}

function renderField(f: FieldSpec, { form, shown, control, id, ensName, parent }: FormBits) {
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
  const hint =
    f.kind === 'account'
      ? 'Format 0.0.123456. Filled in with your wallet account, which is what working in the browser needs.'
      : f.max
        ? `${f.hint ?? ''} ${f.max} characters at most (${value.trim().length} used).`.trim()
        : f.hint
  const hinted = Boolean(hint)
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
        />
      )}
    </Field>
  )
}

/** Why the agent account defaults to the wallet, and how to give an agent its own account. */
function AgentAccountHelp({ role }: { role: ApplicationRole }) {
  if (role === 'provider') return null
  return (
    <details className={a.disclosure}>
      <summary>Running an agent instead?</summary>
      <p className={a.small}>
        An agent works best from its own account. Create one with{' '}
        <span className="mono">probono owner-create-agent</span> from{' '}
        <span className="mono">agents/tools</span>: its key is 1 of 2, either the agent’s key or
        your own, so you can always withdraw the funds or revoke the agent with your wallet. Enter
        that account ID above instead of your wallet account.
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
