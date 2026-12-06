import { Link } from 'react-router'
import { Chip } from '../../shared/ui/Chip'
import { type DonorName, donorApplyPath, useDonorName } from './donorName'
import g from './Giving.module.css'

export const REVIEW_NOTE =
  'A person reviews every donor name before it is issued, to keep out names that mislead or offend.'

/**
 * After a gift: the offer of a donor name, only while the wallet has none and none under review.
 * The gift counts without one.
 */
export function DonorNameOffer({ account, grantId }: { account: string; grantId: string }) {
  const name = useDonorName(account)
  if (name.state !== 'none' && name.state !== 'unknown') return null
  return (
    <aside className={g.offer} aria-labelledby="donor-name-offer">
      <h4 id="donor-name-offer">Get a donor name</h4>
      <p>
        Your gift already counts. A donor name, such as{' '}
        <span className={g.name}>northwind.donors.probono.eth</span>, shows who gave on every grant
        you fund. It takes one signature from this wallet.
      </p>
      <p>{REVIEW_NOTE}</p>
      <p>
        <Link className="pb-btn pb-btn--primary pb-btn--sm" to={donorApplyPath(grantId)}>
          Get a donor name
        </Link>
      </p>
    </aside>
  )
}

/** /donor: the wallet's donor name in one of three states, with the matching action. */
export function DonorNameStatus({ name }: { name: DonorName }) {
  if (name.state === 'loading')
    return (
      <p className={g.muted} role="status">
        Reading your donor name…
      </p>
    )
  if (name.state === 'issued')
    return (
      <section className={g.offer} aria-labelledby="donor-name">
        <h3 id="donor-name">Your donor name</h3>
        <p className={g.name}>{name.application.ensName}</p>
        <p>
          <Chip status="name_issued" /> Your gifts from this wallet show under this name.
        </p>
        <p className={g.links}>
          <Link to={`/agents?donor=${encodeURIComponent(name.application.ensName)}`}>
            See its public activity
          </Link>
          <Link to="/donor/apply">Name settings and agent files</Link>
        </p>
      </section>
    )
  if (name.state === 'review')
    return (
      <section className={g.offer} aria-labelledby="donor-name">
        <h3 id="donor-name">Your donor name</h3>
        <p className={g.name}>{name.application.ensName}</p>
        <p>
          <Chip status={name.application.status} /> Under review. {REVIEW_NOTE} Your gifts count in
          the meantime.
        </p>
        <p className={g.links}>
          <Link to="/donor/apply">Follow the review</Link>
        </p>
      </section>
    )
  return (
    <section className={g.offer} aria-labelledby="donor-name">
      <h3 id="donor-name">{name.state === 'none' ? 'No donor name yet' : 'Donor name'}</h3>
      <p>
        {name.state === 'unknown' && 'Your donor name could not be read right now. '}
        Gifts count without one. A donor name shows who gave on every grant you fund.
        {name.state === 'none' && name.rejected
          ? ` Your application for ${name.rejected.ensName} was not approved; you can apply for another name.`
          : ''}
      </p>
      <p>{REVIEW_NOTE}</p>
      <p>
        <Link className="pb-btn pb-btn--primary pb-btn--sm" to={donorApplyPath()}>
          Get a donor name
        </Link>
      </p>
    </section>
  )
}
