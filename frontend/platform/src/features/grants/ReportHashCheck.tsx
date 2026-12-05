import { useState } from 'react'
import { checkFileHash, type HashCheck } from './hashCheck'

type State = { phase: 'idle' } | { phase: 'checking' } | { phase: 'done'; result: HashCheck }

/** "Check the hash": the browser downloads the file and hashes the bytes itself. */
export function ReportHashCheck({ url, sha256 }: { url: string; sha256: string }) {
  const [state, setState] = useState<State>({ phase: 'idle' })
  const run = async () => {
    setState({ phase: 'checking' })
    setState({ phase: 'done', result: await checkFileHash(url, sha256) })
  }
  const result = state.phase === 'done' ? state.result : null
  return (
    <div data-testid="hash-check">
      <button
        type="button"
        className="pb-btn pb-btn--secondary"
        onClick={run}
        disabled={state.phase === 'checking'}
      >
        {state.phase === 'checking'
          ? 'Downloading and hashing…'
          : result
            ? 'Check again'
            : 'Check the hash'}
      </button>
      <p className="pb-hint" role="status" aria-live="polite">
        {result?.state === 'match' &&
          `Match: the ${result.bytes.toLocaleString('en-GB')} bytes at this address hash to the published SHA-256.`}
        {result?.state === 'mismatch' &&
          `Mismatch: the file at this address hashes to ${result.actual}, not to the published hash. The file was changed after publication, or the link points elsewhere.`}
        {result?.state === 'unreachable' && result.reason}
        {!result && 'Your browser downloads the file and computes its SHA-256 itself.'}
      </p>
    </div>
  )
}
