import type { UseQueryResult } from '@tanstack/react-query'
import type { ReactNode } from 'react'
import s from './QueryState.module.css'
import { formatTime } from './time'

/** Loading, error with retry and last update time, then the content. */
export function QueryState<T>({
  query,
  children,
}: {
  query: UseQueryResult<T>
  children: (data: T) => ReactNode
}) {
  if (query.isPending) return <p className={s.muted}>Loading…</p>

  if (query.isError && query.data === undefined) {
    return (
      <div className={s.error} role="alert">
        <p>Couldn't load this data. {query.error.message}</p>
        <button type="button" onClick={() => query.refetch()}>
          Try again
        </button>
      </div>
    )
  }

  return (
    <>
      {query.isError && (
        <p className={s.stale} role="status">
          Refresh failed. Showing data from {formatTime(query.dataUpdatedAt)}.{' '}
          <button type="button" onClick={() => query.refetch()}>
            Retry
          </button>
        </p>
      )}
      {query.data !== undefined && children(query.data)}
    </>
  )
}
