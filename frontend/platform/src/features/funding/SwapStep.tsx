import { useId, useState } from 'react'
import { formatUnits } from 'viem'
import { formatAmount } from '../../shared/amount'
import { BusyButton } from '../../shared/ui/BusyButton'
import { ConfirmTransaction, useTransaction } from '../../shared/wallet/ConfirmTransaction'
import type { ContractCallIntent } from '../../shared/wallet/intents'
import s from './Funding.module.css'
import {
  type ExchangeRate,
  encodeSwap,
  formatBps,
  parseAmount,
  perHbar,
  referenceOut,
  SWAP_DEADLINE_SECONDS,
  SWAP_FEE_TINYBAR,
  SWAP_GAS,
  swapVerdict,
  TINYBAR_PER_HBAR,
} from './math'
import { quoteUsdcOut, readExchangeRate, type WalletBalances } from './mirror'
import { useNetwork } from './queries'

type Quote = { tinybarIn: bigint; usdcOut: bigint; rate: ExchangeRate; deadline: bigint }

/** HBAR at Hedera's rate for `usdc` micro-USDC, plus 3% for the pool's fee and price impact. */
function suggestHbar(usdc: bigint, rate: ExchangeRate | null): string {
  if (!rate || usdc <= 0n) return ''
  const tinybar = (usdc * BigInt(rate.hbar) * 10_000n * 103n) / (BigInt(rate.cent) * 100n)
  const hbar = (tinybar + TINYBAR_PER_HBAR - 1n) / TINYBAR_PER_HBAR
  return hbar.toString()
}

/**
 * HBAR → USDC on the SaucerSwap V1 pool the team created on testnet, inside the funding dialog.
 * Quote through the Mirror Node, compare with Hedera's rate, refuse beyond 8%, minimum = quote − 1%.
 */
export function SwapStep({
  wallet,
  shortUsdc,
  onSwapped,
}: {
  wallet: WalletBalances
  shortUsdc: bigint
  onSwapped: () => void
}) {
  const net = useNetwork()
  const inputId = useId()
  const route = { whbar: net.swap.whbar, usdc: net.usdc.tokenId }
  const [text, setText] = useState('')
  const [quote, setQuote] = useState<Quote | null>(null)
  const [quoting, setQuoting] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [suggested, setSuggested] = useState(false)
  const [capped, setCapped] = useState(false)
  const tx = useTransaction(() => onSwapped())
  const usdc = (value: bigint) => ({ value, decimals: net.usdc.decimals, symbol: 'USDC' })

  const parsed = parseAmount(text, 8, 'HBAR')

  const getQuote = async () => {
    if (!parsed.ok) return
    setQuoting(true)
    setError(null)
    setQuote(null)
    tx.reset()
    try {
      const [usdcOut, rate] = await Promise.all([
        quoteUsdcOut(parsed.value, net.swap.router, route),
        readExchangeRate(),
      ])
      const deadline = BigInt(Math.floor(Date.now() / 1000) + SWAP_DEADLINE_SECONDS)
      setQuote({ tinybarIn: parsed.value, usdcOut, rate, deadline })
    } catch (cause) {
      setError(
        `No quote: ${cause instanceof Error ? cause.message : String(cause)} Nothing was swapped; try again.`,
      )
    } finally {
      setQuoting(false)
    }
  }

  const suggest = async () => {
    setSuggested(true)
    try {
      const wanted = suggestHbar(shortUsdc, await readExchangeRate())
      // Never suggest more than the wallet can swap, keeping its network fee and 1 HBAR spare.
      const spare = wallet.tinybar - SWAP_FEE_TINYBAR - TINYBAR_PER_HBAR
      const most = spare > 0n ? spare / TINYBAR_PER_HBAR : 0n
      if (wanted && most > 0n && BigInt(wanted) > most) {
        setText(most.toString())
        setCapped(true)
      } else {
        setText(wanted)
      }
    } catch {
      // Leave the field for the person to fill.
    }
  }

  const verdict = quote
    ? swapVerdict({ tinybarIn: quote.tinybarIn, quote: quote.usdcOut, rate: quote.rate, wallet })
    : null
  const expired = quote !== null && Date.now() / 1000 > Number(quote.deadline) - 10
  const intent: ContractCallIntent | null =
    quote && verdict?.ok
      ? {
          kind: 'contractCall',
          contractId: net.swap.router,
          gas: SWAP_GAS,
          payableTinybars: quote.tinybarIn.toString(),
          data: encodeSwap(verdict.minOut, route, wallet.evmAddress, quote.deadline),
          label: `Swap ${formatUnits(quote.tinybarIn, 8)} HBAR for at least ${formatAmount(usdc(verdict.minOut))}`,
        }
      : null

  return (
    <div className={`${s.swap} ${s.stack}`} data-testid="swap-step">
      <p className="pb-eyebrow">Swap HBAR for USDC</p>
      <p className="pb-hint">
        Short by {formatAmount(usdc(shortUsdc))}. You can swap HBAR for USDC on SaucerSwap here. The
        pool was created by the Probono team on testnet and holds only the team's funds, so its
        price is not a market price. The swap is refused if the price is more than 8% from Hedera's
        own rate.
      </p>
      <div className="pb-field">
        <label className="pb-label" htmlFor={inputId}>
          HBAR to swap
        </label>
        <div className="pb-input-group">
          <input
            id={inputId}
            className="pb-input pb-input--mono"
            inputMode="decimal"
            autoComplete="off"
            value={text}
            onChange={(e) => {
              setText(e.target.value)
              setQuote(null)
              setCapped(false)
            }}
          />
          <span className="pb-input-affix">HBAR</span>
        </div>
        {text && !parsed.ok && <p className="pb-error">{parsed.error}</p>}
      </div>
      {capped && (
        <p className="pb-hint">
          That is all the HBAR your wallet can swap; it covers part of the shortfall. Lower the
          amount you give, or add HBAR to your wallet.
        </p>
      )}
      <p className={s.row}>
        {!suggested && (
          <button type="button" className="pb-btn pb-btn--ghost pb-btn--sm" onClick={suggest}>
            Suggest an amount
          </button>
        )}
        <BusyButton
          className="pb-btn pb-btn--secondary pb-btn--sm"
          busy={quoting}
          busyLabel="Getting a quote…"
          disabled={!quoting && !parsed.ok}
          onClick={getQuote}
        >
          {quote ? 'Quote again' : 'Get a quote'}
        </BusyButton>
      </p>
      {error && (
        <p className="pb-error" role="alert">
          {error}
        </p>
      )}
      {quote && (
        <dl className="pb-facts" aria-label="Swap quote">
          <div>
            <dt>You get (quote)</dt>
            <dd className="pb-numeric">{formatAmount(usdc(quote.usdcOut))}</dd>
          </div>
          <div>
            <dt>Pool rate</dt>
            <dd className="pb-numeric">
              {formatAmount(usdc(perHbar(quote.tinybarIn, quote.usdcOut)))} per HBAR
            </dd>
          </div>
          <div>
            <dt>Hedera rate</dt>
            <dd className="pb-numeric">
              {formatAmount(usdc(referenceOut(TINYBAR_PER_HBAR, quote.rate)))} per HBAR
            </dd>
          </div>
          <div>
            <dt>Difference</dt>
            <dd className="pb-numeric">
              {verdict?.deviation != null ? formatBps(verdict.deviation) : '—'} (limit 8%)
            </dd>
          </div>
          {verdict?.ok && (
            <div className="pb-facts__wide">
              <dt>Minimum you accept</dt>
              <dd className="pb-numeric">
                {formatAmount(usdc(verdict.minOut))}, the quote less 1%. If the pool would pay less,
                the swap fails and you pay only the network fee.
              </dd>
            </div>
          )}
        </dl>
      )}
      {verdict && !verdict.ok && (
        <p className="pb-error" role="alert">
          {verdict.error}
        </p>
      )}
      {intent &&
        (expired && tx.phase === 'review' ? (
          <p className="pb-hint">The quote is older than two minutes. Get a new quote.</p>
        ) : (
          <ConfirmTransaction
            intent={intent}
            why="Swaps on SaucerSwap: your HBAR goes into the pool and USDC comes back to your account. The swap is valid for two minutes."
            phase={tx.phase}
            error={tx.error}
            tx={tx.tx}
            onConfirm={() => {
              // The quote may have aged since it was shown: refuse a stale one, and give the
              // wallet the full deadline from the moment of confirming.
              if (!quote || !verdict?.ok || Date.now() / 1000 > Number(quote.deadline) - 10) {
                setQuote(null)
                setError('The quote is out of date. Get a new quote; nothing was swapped.')
                return
              }
              const deadline = BigInt(Math.floor(Date.now() / 1000) + SWAP_DEADLINE_SECONDS)
              void tx.send({
                ...intent,
                data: encodeSwap(verdict.minOut, route, wallet.evmAddress, deadline),
              })
            }}
            onCancel={() => {
              tx.reset()
              setQuote(null)
            }}
            confirmLabel="Swap in wallet"
          />
        ))}
      {tx.phase === 'sent' && (
        <p className="pb-hint" role="status">
          Swap sent. Your USDC balance above updates in a few seconds.
        </p>
      )}
    </div>
  )
}
