import { useMutation, useQueryClient } from '@tanstack/react-query'
import { type FormEvent, useEffect, useRef } from 'react'
import { networkFrom, usePlatformConfig } from '../../integrations/platform'
import { BusyButton } from '../../shared/ui/BusyButton'
import a from '../applications/Apply.module.css'
import { pairUp, renderField } from '../applications/ApplyScreen'
import { ROLES } from '../applications/roles'
import { SubmitStatus } from '../applications/SubmitStatus'
import { useApplicationFlow } from '../applications/useApplicationFlow'
import { useApplicationForm } from '../applications/useApplicationForm'
import { validateForm } from '../applications/validation'
import { attachApplication, type Pairing, pairingErrorText } from './api'
import { rememberPairedApplication } from './storage'

/**
 * Step 5: the role's application form with the agent's new account filled in and fixed. The wallet
 * signs it as on /lab and /providers/apply; once the platform API takes it (201), the application
 * is linked to the pairing so the agent learns its name when it is issued.
 */
export function ConnectApply({
  pairing,
  accountId,
}: {
  pairing: Pairing & { role: 'lab' | 'provider' }
  accountId: string
}) {
  const role = pairing.role
  const spec = ROLES[role]
  const config = usePlatformConfig()
  const parent = networkFrom(config.data).ens[spec.parent]
  const ensName = (label: string) => `${label}.${parent}`
  const fields = spec.fields.filter((f) => f.name !== 'agentAccount')
  const empty: Record<string, string> = Object.fromEntries(spec.fields.map((f) => [f.name, '']))
  const { form, shown, control, check, formRef, id, discardDraft } = useApplicationForm<
    Record<string, string>
  >(
    { ...empty, agentAccount: accountId },
    (values) => validateForm(role, { ...values, agentAccount: accountId }),
    fields.map((f) => f.name),
    `probono.connect.${pairing.code}`,
  )
  const flow = useApplicationFlow(role)
  const client = useQueryClient()
  const link = useMutation({
    mutationFn: (applicationId: string) => attachApplication(pairing.code, applicationId),
    onSuccess: (next, applicationId) => {
      rememberPairedApplication(applicationId)
      client.setQueryData(['pairing', pairing.code], next)
      discardDraft()
    },
  })

  // Link the application as soon as the platform API has taken it; once per application.
  const applicationId = flow.result?.ok ? flow.result.id : null
  const linked = useRef<string | null>(null)
  useEffect(() => {
    if (!applicationId || linked.current === applicationId) return
    linked.current = applicationId
    link.mutate(applicationId)
  }, [applicationId, link])

  const locked = flow.busy || flow.phase === 'submitted'
  const onSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (locked || !check()) return
    void flow.submit({
      form: { ...form, agentAccount: accountId },
      ensName: ensName(form.label ?? ''),
      agentAccount: accountId,
    })
  }

  return (
    <form ref={formRef} className={a.form} noValidate onSubmit={onSubmit}>
      <fieldset className={a.fieldset} disabled={locked}>
        <legend className="pb-visually-hidden">{spec.title}</legend>
        {pairUp(fields).map((group) =>
          group.length === 2 ? (
            <div className={a.grid2} key={group[0]?.name}>
              {group.map((f) => renderField(f, { form, shown, control, id, ensName, parent }))}
            </div>
          ) : (
            group.map((f) => renderField(f, { form, shown, control, id, ensName, parent }))
          ),
        )}
        <dl className="pb-facts">
          <div>
            <dt>{role === 'provider' ? 'Payment account' : 'Agent account'}</dt>
            <dd className="mono">{accountId}</dd>
          </div>
        </dl>
      </fieldset>
      <div className={a.actions}>
        <BusyButton
          type="submit"
          className="pb-btn pb-btn--primary"
          busy={flow.busy}
          busyLabel={flow.busyLabel}
          disabled={flow.phase === 'submitted'}
        >
          Sign and submit
        </BusyButton>
      </div>
      <SubmitStatus flow={flow} onRetry={flow.reset} />
      {link.isPending && (
        <p className="pb-hint" role="status">
          Linking the application to your agent…
        </p>
      )}
      {link.isError && applicationId && (
        <div className="pb-error" role="alert">
          <p>{pairingErrorText(link.error)}</p>
          <button
            type="button"
            className="pb-btn pb-btn--secondary pb-btn--sm"
            onClick={() => link.mutate(applicationId)}
          >
            Try linking again
          </button>
        </div>
      )}
    </form>
  )
}
