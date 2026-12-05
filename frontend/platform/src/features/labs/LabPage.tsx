import { type FormEvent, useCallback, useEffect } from 'react'
import { env } from '../../integrations/env'
import { Page } from '../../shared/ui/Page'
import { useWallet } from '../../shared/wallet/WalletProvider'
import a from '../applications/Apply.module.css'
import { Field } from '../applications/Field'
import { SubmitStatus } from '../applications/SubmitStatus'
import { useApplicationFlow } from '../applications/useApplicationFlow'
import { useApplicationForm } from '../applications/useApplicationForm'
import { usePrefillAccount } from '../applications/usePrefillAccount'
import { WalletStep } from '../applications/WalletStep'
import { ApplicationStatusCard } from './ApplicationStatusCard'
import type { LabApplication } from './api'
import { sampleApplication, samplePluginNetwork } from './fixtures'
import { PluginSettings } from './PluginSettings'
import {
  type ApplicationForm,
  DESCRIPTION_MAX,
  isValidLabel,
  LAB_PARENT,
  labEnsName,
  validateApplication,
} from './validation'

// Lab application: connect a Hedera wallet, fill the form, sign it (HIP-820 hedera_signMessage)
// and submit it through features/applications/submit.ts. Where it goes and how it is reviewed
// waits for the backend decision; until then the Worker acknowledges without storing.
// With VITE_MOCKS=1 a sample wallet connects and the side column shows the sample review.

const EMPTY: ApplicationForm = {
  labName: '',
  website: '',
  email: '',
  label: '',
  agentAccount: '',
  description: '',
}

const FIELD_ORDER = ['labName', 'website', 'email', 'label', 'agentAccount', 'description'] as const

export function LabPage() {
  const wallet = useWallet()
  const flow = useApplicationFlow('lab')
  const { form, setForm, shown, control, check, formRef, id } = useApplicationForm(
    EMPTY,
    validateApplication,
    FIELD_ORDER,
  )
  const setAgent = useCallback(
    (agentAccount: string) => setForm((f) => ({ ...f, agentAccount })),
    [setForm],
  )
  usePrefillAccount(wallet.accountId, form.agentAccount, setAgent)

  const { preload } = wallet
  useEffect(preload, [preload])

  const connected = wallet.status === 'connected' && wallet.accountId !== null
  const locked = flow.busy || flow.phase === 'submitted'

  const onSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (!connected || locked || !check()) return
    void flow.submit({
      form,
      ensName: labEnsName(form.label),
      agentAccount: form.agentAccount,
    })
  }

  // Sample review in mock mode: the fixture's timeline, with what the user submitted.
  const submitted = flow.phase === 'submitted'
  const shownApplication: LabApplication =
    submitted && flow.payload
      ? {
          ...sampleApplication,
          labName: form.labName.trim(),
          website: form.website.trim(),
          label: form.label,
          ensName: labEnsName(form.label),
          agentAccount: form.agentAccount.trim(),
          ownerAccount: flow.payload.accountId,
          description: form.description.trim(),
        }
      : sampleApplication

  const submitNote = connected ? null : 'Connect your wallet to submit.'

  return (
    <Page className={a.page}>
      <header className={a.intro}>
        <h1 className="pb-title">Apply as a lab</h1>
        <p className={a.lede}>
          Get a name under {LAB_PARENT} so donors can fund your compute. Your application and its
          review are public.
        </p>
      </header>

      <div className={a.cols}>
        <div className={a.main}>
          <p className="pb-eyebrow">{submitted ? 'Your application' : 'Before submitting'}</p>

          <WalletStep body="You sign the application with your own Hedera account, for example in HashPack, Kabila or Dropp. Probono never holds your keys." />

          <section className="pb-card pb-card--boxed" aria-labelledby={id('apply')}>
            <div className={a.stepHead}>
              <span className={a.step} aria-hidden="true">
                2
              </span>
              <h2 id={id('apply')} className="pb-card__title">
                Tell us about your lab
              </h2>
            </div>
            <form ref={formRef} className={a.form} noValidate onSubmit={onSubmit}>
              <fieldset className={a.fieldset} disabled={locked}>
                <legend className="pb-visually-hidden">Lab application</legend>
                <div className={a.grid2}>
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
                  hint="The Hedera account your research agent pays providers from, format 0.0.123456. Filled in with your wallet account; change it if your agent has its own."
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

        {env.mocks ? (
          <aside className={a.side} aria-label={submitted ? 'Your application' : 'Example'}>
            <p className={`pb-eyebrow ${a.sideHead}`}>
              {submitted ? 'After the name is issued' : 'Example: after the name is issued'}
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
          <aside className={a.side} aria-labelledby={id('after')}>
            <p className="pb-eyebrow">After the name is issued</p>
            <section className="pb-card">
              <h2 id={id('after')} className="pb-card__title">
                What your lab receives
              </h2>
              <p className={a.small}>
                A reviewer checks your application and issues your name under {LAB_PARENT}. The name
                points to your agent's Hedera account.
              </p>
              <p className={a.small}>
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
