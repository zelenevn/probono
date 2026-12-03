import s from './StatusChip.module.css'

export type Status =
  | 'authorised'
  | 'settled'
  | 'matched'
  | 'unmatched'
  | 'expired'
  | 'submitted'
  | 'approved'
  | 'name-issued'
  | 'rejected'
  | 'pass'
  | 'fail'

export function StatusChip({ status, label }: { status: Status; label?: string }) {
  return (
    <span className={s.chip} data-status={status}>
      {label ?? status.replace('-', ' ')}
    </span>
  )
}
