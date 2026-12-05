import { type FormEvent, useCallback, useEffect } from 'react'
import { Link } from 'react-router'
import { Page } from '../../shared/ui/Page'
import { useWallet } from '../../shared/wallet/WalletProvider'
import a from '../applications/Apply.module.css'
import { Field } from '../applications/Field'
import { SubmitStatus } from '../applications/SubmitStatus'
import { useApplicationFlow } from '../applications/useApplicationFlow'
import { useApplicationForm } from '../applications/useApplicationForm'
import { usePrefillAccount } from '../applications/usePrefillAccount'
import { WalletStep } from '../applications/WalletStep'
import { isValidLabel } from '../labs/validation'
import {
  DONOR_FIELD_ORDER,
  DONOR_PARENT,
  type DonorApplicationForm,
  donorEnsName,
  NOTE_MAX,
  validateDonorApplication,
} from './application'

// Donor application: connect a Hedera wallet, describe the donor and its agent, sign
// (HIP-820 hedera_signMessage) and submit through features/applications/submit.ts. Persistence
// and approval wait for the backend decision.

const EMPTY: DonorApplicationForm = {
  donorName: '',
  website: '',
  email: '',
  label: '',
  agentAccount: '',
  researchFields: '',
  budgetHbar: '',
  note: '',
}

export function DonorApplyPage() {
  const wallet = useWallet()
  const flow = useApplicationFlow('donor')
  const { form, setForm, shown, control, check, formRef, id } = useApplicationForm(
    EMPTY,
    validateDonorApplication,
    DONOR_FIELD_ORDER,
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
      ensName: donorEnsName(form.label),
      agentAccount: form.agentAccount,
    })
  }

  const submitNote = connected ? null : 'Connect your wallet to submit.'

  return (
    <Page className={a.page}>
      <header className={a.intro}>
        <p className="pb-eyebrow">
          <Link to="/donor">For donors</Link>
        </p>
        <h1 className="pb-title">Apply to donate</h1>
        <p className={a.lede}>
          Get a name under {DONOR_PARENT} for your donor agent. Labs and reviewers see who funds
          their requests, and your agent's checks are public.
        </p>
      </header>

      <div className={a.cols}>
        <div className={a.main}>
          <p className="pb-eyebrow">Before submitting</p>

          <WalletStep body="You sign the application with your own Hedera account, for example in HashPack, Kabila or Dropp. Probono never holds your keys or your HBAR." />

          <section className="pb-card pb-card--boxed" aria-labelledby={id('apply')}>
            <div className={a.stepHead}>
              <span className={a.step} aria-hidden="true">
                2
              </span>
              <h2 id={id('apply')} className="pb-card__title">
                Tell us about your giving
              </h2>
            </div>
            <form ref={formRef} className={a.form} noValidate onSubmit={onSubmit}>
              <fieldset className={a.fieldset} disabled={locked}>
                <legend className="pb-visually-hidden">Donor application</legend>
                <div className={a.grid2}>
                  <Field
                    id={id('donorName')}
                    label="Donor or organisation name"
                    error={shown('donorName')}
                  >
                    <input
                      className="pb-input"
                      autoComplete="organization"
                      placeholder="Northwind Science Fund"
                      {...control('donorName')}
                    />
                  </Field>
                  <Field id={id('website')} label="Website" error={shown('website')}>
                    <input
                      className="pb-input"
                      type="url"
                      inputMode="url"
                      autoComplete="url"
                      placeholder="https://your-fund.org"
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
                    placeholder="grants@your-fund.org"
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
                        {donorEnsName(isValidLabel(form.label) ? form.label : 'your-label')}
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
                      placeholder="northwind"
                      {...control('label', true)}
                    />
                    <span className="pb-input-affix">.{DONOR_PARENT}</span>
                  </div>
                </Field>
                <Field
                  id={id('agentAccount')}
                  label="Donor agent account ID"
                  hint="The Hedera account your donor agent funds requests from, format 0.0.123456. Filled in with your wallet account; change it if your agent has its own."
                  error={shown('agentAccount')}
                >
                  <input
                    className="pb-input pb-input--mono"
                    inputMode="decimal"
                    spellCheck={false}
                    placeholder="0.0.4823200"
                    {...control('agentAccount', true)}
                  />
                </Field>
                <div className={a.grid2}>
                  <Field
                    id={id('researchFields')}
                    label="Research fields of interest"
                    hint="Separate fields with commas."
                    error={shown('researchFields')}
                  >
                    <input
                      className="pb-input"
                      placeholder="genomics, rare disease"
                      {...control('researchFields', true)}
                    />
                  </Field>
                  <Field
                    id={id('budgetHbar')}
                    label="Intended budget (HBAR)"
                    hint="A plan, not a commitment."
                    error={shown('budgetHbar')}
                  >
                    <div className="pb-input-group">
                      <input
                        className="pb-input pb-input--mono"
                        inputMode="decimal"
                        placeholder="2500"
                        {...control('budgetHbar', true)}
                      />
                      <span className="pb-input-affix">HBAR</span>
                    </div>
                  </Field>
                </div>
                <Field
                  id={id('note')}
                  label="Short note (optional)"
                  hint={`For reviewers. ${NOTE_MAX} characters at most (${form.note.trim().length} used).`}
                  error={shown('note')}
                >
                  <textarea className="pb-input" rows={3} {...control('note', true)} />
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

        <aside className={a.side} aria-labelledby={id('after')}>
          <p className="pb-eyebrow">After approval</p>
          <section className="pb-card">
            <h2 id={id('after')} className="pb-card__title">
              What your agent receives
            </h2>
            <p className={a.small}>
              A reviewer checks your application and issues your name under {DONOR_PARENT}. The name
              points to your donor agent's Hedera account, so labs and the platform can tell which
              donor funded a request.
            </p>
            <p className={a.small}>
              You keep control of your HBAR. Your agent funds only requests that pass its five
              checks against your mandate. It cannot judge scientific merit.
            </p>
          </section>
        </aside>
      </div>
    </Page>
  )
}
