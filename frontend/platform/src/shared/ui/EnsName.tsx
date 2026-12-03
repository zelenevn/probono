import { Link } from 'react-router'

/** pb-ens: label in bold, parent muted. Links to the lab or provider page when `to` is set. */
export function EnsName({
  name,
  to,
  unresolved,
}: {
  name: string
  to?: string
  unresolved?: boolean
}) {
  const dot = name.indexOf('.')
  const labelPart = dot === -1 ? name : name.slice(0, dot)
  const parent = dot === -1 ? '' : name.slice(dot)
  const content = (
    <>
      <span className="pb-ens__mark" aria-hidden="true">
        <svg viewBox="0 0 10 10" aria-hidden="true">
          <circle cx="5" cy="5" r="3" fill="none" stroke="currentColor" strokeWidth="1.6" />
        </svg>
      </span>
      <span className="pb-ens__text" title={name}>
        <span className="pb-ens__label">{labelPart}</span>
        <span className="pb-ens__parent">{parent}</span>
      </span>
    </>
  )
  const state = unresolved ? 'unresolved' : undefined
  return to ? (
    <Link className="pb-ens" to={to} data-state={state}>
      {content}
    </Link>
  ) : (
    <span className="pb-ens" data-state={state}>
      {content}
    </span>
  )
}
