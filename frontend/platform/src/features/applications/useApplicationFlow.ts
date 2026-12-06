import { useCallback, useState } from 'react'
import { WALLET_BUSY } from '../../shared/wallet/ConfirmTransaction'
import { useWallet } from '../../shared/wallet/WalletProvider'
import type { ApplicationRole } from './message'
import { type ApplicationPayload, applicationMessage, cleanForm, toPayload } from './payload'
import { rememberApplication } from './storage'
import { type SubmitResult, submitApplication } from './submit'

// Shared by the lab, donor and provider applications: sign → submit → status. The screens own connecting
// and the form; this hook takes a valid form and does the rest.

export type FlowPhase = 'editing' | 'signing' | 'submitting' | 'submitted' | 'failed'

export type FlowState = {
  phase: FlowPhase
  /** The signed application, once the wallet signed: kept on failure so it can be copied. */
  payload: ApplicationPayload | null
  result: SubmitResult | null
  error: string | null
}

const INITIAL: FlowState = { phase: 'editing', payload: null, result: null, error: null }

export function useApplicationFlow(role: ApplicationRole) {
  const wallet = useWallet()
  const [state, setState] = useState<FlowState>(INITIAL)

  const submit = useCallback(
    async (input: { form: Record<string, string>; ensName: string; agentAccount: string }) => {
      const accountId = wallet.accountId
      if (wallet.status !== 'connected' || !accountId) return
      const draft = {
        role,
        form: cleanForm(input.form),
        ensName: input.ensName,
        agentAccount: input.agentAccount.trim(),
        accountId,
        domain: window.location.host,
      }

      setState({ ...INITIAL, phase: 'signing' })
      let payload: ApplicationPayload
      try {
        const message = await applicationMessage(draft)
        const { signatureMap } = await wallet.signMessage(message)
        payload = toPayload(draft, message, signatureMap)
      } catch (e) {
        setState({
          ...INITIAL,
          phase: 'failed',
          error: `The wallet did not sign the application${e instanceof Error && e.message ? `: ${e.message}` : '.'}`,
        })
        return
      }

      setState({ phase: 'submitting', payload, result: null, error: null })
      const result = await submitApplication(payload)
      if (result.ok) rememberApplication({ id: result.id, role, account: accountId })
      setState({
        phase: result.ok ? 'submitted' : 'failed',
        payload,
        result,
        error: result.ok ? null : result.error,
      })
    },
    [role, wallet],
  )

  /** Back to editing after a failure; a new submit signs again with a fresh nonce. */
  const reset = useCallback(() => setState(INITIAL), [])

  return {
    ...state,
    submit,
    reset,
    busy: state.phase === 'signing' || state.phase === 'submitting',
    /** The submit button's label while busy: the wallet first, then the platform. */
    busyLabel: state.phase === 'submitting' ? 'Sending…' : WALLET_BUSY,
  }
}
