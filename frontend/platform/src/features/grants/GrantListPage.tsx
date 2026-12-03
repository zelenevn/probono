import { Link } from 'react-router'
import { formatAmount } from '../../shared/amount'
import { PageHeader } from '../../shared/PageHeader'
import { QueryState } from '../../shared/QueryState'
import s from './grants.module.css'
import { useGrants } from './queries'

export function GrantListPage() {
  const query = useGrants()
  return (
    <>
      <PageHeader
        title="Grants"
        lede="Research requests funded by donors. Every payment and receipt is public."
      />
      <QueryState query={query}>
        {(grants) =>
          grants.length === 0 ? (
            <p>No grants yet. They appear here once a lab's agent publishes a request.</p>
          ) : (
            <ul className={s.list}>
              {grants.map((g) => (
                <li key={g.id} className={s.item}>
                  <Link to={`/grants/${encodeURIComponent(g.id)}`} className={s.title}>
                    {g.title}
                  </Link>
                  <span className="mono">{g.lab.ensName}</span>
                  <span>
                    {formatAmount(g.raised)} of {formatAmount(g.budget)} · {g.status}
                  </span>
                </li>
              ))}
            </ul>
          )
        }
      </QueryState>
    </>
  )
}
