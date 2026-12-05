import { Chip } from '../../shared/ui/Chip'
import type { DecisionView } from './source'

/** Executed only when the ledger (or, for a sample, the record) confirms the swap. */
export function DecisionChip({ d }: { d: DecisionView }) {
  if (d.verdict === 'rejected') return <Chip status="rejected" />
  if (d.swap) {
    const ledger = d.swap.ledger
    if (ledger.state === 'sample' || (ledger.state === 'found' && ledger.result === 'SUCCESS'))
      return <Chip tone="success">Executed</Chip>
    if (ledger.state === 'found') return <Chip tone="danger">Swap failed</Chip>
    return <Chip tone="warning">Swap unconfirmed</Chip>
  }
  return <Chip status="approved" />
}
