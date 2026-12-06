import { type FormEvent, useId, useState } from 'react'
import { useSearchParams } from 'react-router'
import { networkFrom, usePlatformConfig } from '../../integrations/platform'
import { probono } from '../../integrations/probono'
import { type Amount, formatAmount } from '../../shared/amount'
import { hashscanAccount } from '../../shared/explorer'
import { QueryState } from '../../shared/QueryState'
import { formatTime } from '../../shared/time'
import { ExtLink } from '../../shared/ui/ExtLink'
import { HashId } from '../../shared/ui/HashId'
import { Page } from '../../shared/ui/Page'
import { ConfirmTransaction, useTransaction } from '../../shared/wallet/ConfirmTransaction'
import type { TransactionIntent } from '../../shared/wallet/intents'
import { useWallet } from '../../shared/wallet/WalletProvider'
import { WalletStep } from '../applications/WalletStep'
import l from '../decisions/layout.module.css'
import s from '../donor/DonorPage.module.css'
import { useAgentAccount } from '../donor/queries'
import { ACCOUNT_ID, type AgentAccount } from './account'
import { revokeIntent, withdrawPlan } from './actions'
import { checkOwnerKey, simpleMirrorKey } from './key'

const hbar = (value: bigint): Amount => ({ value, decimals: 8, symbol: 'HBAR' })
const usdc = (value: bigint): Amount => ({
  value,
  decimals: probono.usdc.decimals,
  symbol: 'USDC',
})

export function OwnerPage() {
  const [params, setParams] = useSearchParams()
  const agent = params.get('account')?.trim() ?? ''
  const valid = ACCOUNT_ID.test(agent)

  return (
    <Page>
      <header className={s.header}>
        <h1 className="pb-title">Agent owner</h1>
        <p className={s.lede}>
          Your agent's account has a 1-of-2 key: the agent's key or yours, and either can sign
          alone. With your wallet you can empty the account or remove the agent's key. The agent's
          tools never change the key.
        </p>
      </header>
      <div className={l.cols}>
        <div className={l.main}>
          <WalletStep body="Connect the wallet that created your agent's account." />
          <AgentLookup key={agent} initial={agent} onSubmit={(a) => setParams({ account: a })} />
          {agent !== '' && !valid && (
            <p className="pb-error" role="alert">
              {agent} is not a Hedera account ID such as 0.0.12345.
            </p>
          )}
          {valid && <AgentPanel agent={agent} />}
        </div>
      </div>
    </Page>
  )
}

function AgentLookup({ initial, onSubmit }: { initial: string; onSubmit: (a: string) => void }) {
  const id = useId()
  const submit = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault()
    const value = String(new FormData(e.currentTarget).get('account') ?? '').trim()
    if (value) onSubmit(value)
  }
  return (
    <form className={`pb-card pb-card--boxed ${s.lookup}`} onSubmit={submit}>
      <div className="pb-field">
        <label className="pb-label" htmlFor={id}>
          Agent account
        </label>
        <input
          className="pb-input pb-input--mono"
          id={id}
          name="account"
          defaultValue={initial}
          placeholder="0.0.12345"
          autoComplete="off"
          spellCheck={false}
          inputMode="decimal"
        />
      </div>
      <div>
        <button type="submit" className="pb-btn pb-btn--primary">
          Show account
        </button>
      </div>
    </form>
  )
}

function AgentPanel({ agent }: { agent: string }) {
  const wallet = useWallet()
  const query = useAgentAccount(agent)
  const owner = wallet.status === 'connected' ? wallet.accountId : null
  return (
    <section className="pb-card" aria-labelledby="agent-account">
      <h2 id="agent-account" className="pb-card__title">
        Agent account <HashId value={agent} label="agent account ID" />
      </h2>
      <QueryState query={query}>
        {(a) => (
          <>
            <dl className={l.rows}>
              <div>
                <dt>HBAR</dt>
                <dd>{formatAmount(hbar(a.hbar))}</dd>
              </div>
              <div>
                <dt>USDC</dt>
                <dd>{a.usdc === null ? 'Not associated' : formatAmount(usdc(a.usdc))}</dd>
              </div>
              <div>
                <dt>Checked</dt>
                <dd>{formatTime(a.checkedAt, true)}</dd>
              </div>
            </dl>
            <ExtLink href={hashscanAccount(agent)}>Agent account on HashScan</ExtLink>
            {a.deleted ? (
              <p className="pb-notice" role="status">
                This account is deleted.
              </p>
            ) : owner === null ? (
              <p className={s.muted}>
                Connect your wallet to see whether your key controls this account.
              </p>
            ) : (
              <OwnerActions agent={a} owner={owner} onDone={() => void query.refetch()} />
            )}
          </>
        )}
      </QueryState>
    </section>
  )
}

type Action = { kind: 'withdraw' | 'revoke'; intent: TransactionIntent; note: string | null }

function OwnerActions({
  agent,
  owner,
  onDone,
}: {
  agent: AgentAccount
  owner: string
  onDone: () => void
}) {
  const ownerQuery = useAgentAccount(owner)
  const { usdc } = networkFrom(usePlatformConfig().data)
  const [action, setAction] = useState<Action | null>(null)
  const tx = useTransaction(() => onDone())

  return (
    <QueryState query={ownerQuery}>
      {(ownerAccount) => {
        const ownerKey = simpleMirrorKey(ownerAccount.key)
        if (!ownerKey)
          return (
            <p className="pb-notice" role="status">
              Your account {owner} does not have a single ED25519 or ECDSA key, so it cannot be
              matched to the agent account's key.
            </p>
          )
        const check = checkOwnerKey(agent.key, ownerKey.hex)
        if (!check.ok)
          return (
            <p className="pb-notice" role="status">
              Your key does not control this account: {check.detail}
            </p>
          )
        const plan = withdrawPlan(
          agent,
          { accountId: owner, usdcAssociated: ownerAccount.usdc !== null },
          usdc,
        )
        const choose = (next: Action) => {
          tx.reset()
          setAction(next)
        }
        return (
          <>
            <p className="pb-hint" role="status">
              Your key is one of the two keys on this account, so your wallet can act for it.
            </p>
            {action === null || tx.phase !== 'signing' ? (
              <p className={s.actions}>
                <button
                  type="button"
                  className="pb-btn pb-btn--primary"
                  disabled={!plan.ok}
                  onClick={() =>
                    plan.ok && choose({ kind: 'withdraw', intent: plan.intent, note: plan.note })
                  }
                >
                  Withdraw all
                </button>
                <button
                  type="button"
                  className="pb-btn pb-btn--ghost"
                  onClick={() =>
                    choose({
                      kind: 'revoke',
                      intent: revokeIntent(agent.accountId, check.owner),
                      note: null,
                    })
                  }
                >
                  Remove agent key
                </button>
                {!plan.ok && <span className={s.muted}>{plan.reason}</span>}
              </p>
            ) : null}
            {action && (
              <>
                {action.note && (
                  <p className="pb-notice" role="status">
                    {action.note}
                  </p>
                )}
                <ConfirmTransaction
                  intent={action.intent}
                  why={
                    action.kind === 'withdraw'
                      ? 'Moves all HBAR and USDC on the agent account to your account. Your wallet pays the fee.'
                      : "Sets the agent account's key to your key alone. After it the agent can no longer sign for the account."
                  }
                  phase={tx.phase}
                  error={tx.error}
                  tx={tx.tx}
                  onConfirm={() => void tx.send(action.intent)}
                  onCancel={() => setAction(null)}
                />
              </>
            )}
          </>
        )
      }}
    </QueryState>
  )
}
