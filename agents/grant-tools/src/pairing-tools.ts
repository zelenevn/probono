import { z } from 'zod'
import { REFUSALS_ARE_RESULTS } from './fields.ts'
import { defineTool, type ToolSpec } from './tools.ts'

export const RESTART_STEP =
  'Restart the tools server so it uses the connection: in Claude Code run /mcp and reconnect probono, or start a new session.'

export const FINGERPRINT_WARNING =
  'Tell the user to continue in the browser only if they asked you to connect this agent, and only if the page shows the same fingerprint.'

const startPairing = defineTool({
  name: 'start_pairing',
  title: 'Connect this agent to a wallet',
  description: `Start connecting this agent to an account its owner controls. The tools make the agent's own key on this machine and open a pairing on the Probono platform; the result is a link, a short code and a fingerprint. Show all three to the user and ask them to open the link and connect their wallet: the wallet creates and funds the agent's account in one transaction, with a key that is the agent's key or the owner's wallet key, and on the same page the user applies for the agent's name. Then call connection_status to finish. While a pairing is still waiting, calling this again returns the same link and code. Moves no money; no key leaves the machine or the wallet. Refused with already_connected once the agent has a connection. ${REFUSALS_ARE_RESULTS}`,
  kind: 'post',
  beforeConnection: true,
  input: z.object({}),
  run: async (_input, { backend, config }) => {
    const started = await backend.startPairing(config.role)
    return {
      data: {
        link: started.pending.url,
        code: started.pending.code,
        fingerprint: started.pending.fingerprint,
        expiresAt: started.pending.expiresAt,
        reused: started.reused,
        warning: FINGERPRINT_WARNING,
        next: 'Show the user the link, the code and the fingerprint, wait until they say they are done, then call connection_status.',
      },
    }
  },
})

function nextAfterConnected(restartNeeded: boolean, named: boolean, buyer: boolean): string {
  if (restartNeeded) return RESTART_STEP
  if (named || buyer) return 'The agent is connected.'
  return 'The agent is connected; its name is not issued yet. Check again later with connection_status.'
}

const connectionStatus = defineTool({
  name: 'connection_status',
  title: 'Read and finish the connection',
  description: `Read where this agent's connection stands and finish it: once the wallet has created the account, the tools check on the Mirror Node that the account's key lets this agent's key sign, then save the account in the agent's connection file; once the name is issued, they save the name too. States: not_connected (no pairing; call start_pairing), waiting (the user has not finished in the browser), expired (the code ran out; start again), connected (with the account, the owner's account and, when issued, the name). restartNeeded says the tools server must be restarted before the other tools can use what was saved. Safe to call any number of times; moves no money. ${REFUSALS_ARE_RESULTS}`,
  kind: 'read',
  beforeConnection: true,
  input: z.object({}),
  run: async (_input, { backend, config, connected }) => {
    const state = await backend.pairingStatus(config.role)
    if (state.state === 'not_connected') {
      return { data: { state: 'not_connected', next: 'Call start_pairing.' } }
    }
    if (state.state === 'expired') {
      return {
        data: {
          state: 'expired',
          code: state.pending.code,
          next: 'The code expired with no account. Call start_pairing for a new link and code.',
        },
      }
    }
    if (state.state === 'waiting') {
      return {
        data: {
          state: 'waiting',
          link: state.pending.url,
          code: state.pending.code,
          fingerprint: state.pending.fingerprint,
          expiresAt: state.pending.expiresAt,
          next: 'The user has not finished in the browser yet. Wait, then call connection_status again.',
        },
      }
    }
    const { connection, application, pairing } = state
    const restartNeeded = !connected || state.named
    return {
      data: {
        state: 'connected',
        accountId: connection.accountId,
        ownerAccount: connection.ownerAccount,
        ensName: connection.ensName,
        applicationId: pairing?.applicationId ?? null,
        applicationStatus: application?.status ?? (connection.ensName ? 'name_issued' : null),
        rejectionReason: application?.rejectionReason ?? null,
        restartNeeded,
        next: nextAfterConnected(
          restartNeeded,
          connection.ensName !== null,
          config.role === 'buyer',
        ),
      },
    }
  },
})

export const pairingTools: readonly ToolSpec[] = [startPairing, connectionStatus]
