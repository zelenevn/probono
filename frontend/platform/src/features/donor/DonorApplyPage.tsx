import { Link, useSearchParams } from 'react-router'
import { ApplyScreen } from '../applications/ApplyScreen'
import { grantPath } from '../grants/GrantCard'
import { useGrant } from '../grants/queries'
import { REVIEW_NOTE } from './DonorNameCard'
import g from './Giving.module.css'

/**
 * /donor/apply: apply for a name under donors.probono.eth and follow it to the next step.
 * From the thank-you after a gift (?from=grant&grant=<id>) it names the grant just funded.
 */
export function DonorApplyPage() {
  const [params] = useSearchParams()
  const grantId = params.get('from') === 'grant' ? params.get('grant')?.trim() || null : null
  return (
    <ApplyScreen
      applicant="donor"
      context={
        grantId ? <FundedGrant grantId={grantId} /> : <p className={g.muted}>{REVIEW_NOTE}</p>
      }
    />
  )
}

function FundedGrant({ grantId }: { grantId: string }) {
  const grant = useGrant(grantId)
  return (
    <div className={g.offer} data-testid="funded-grant">
      <p>
        You funded <Link to={grantPath(grantId)}>{grant.data?.title ?? `grant ${grantId}`}</Link>.
        Thank you. Your gift already counts; a donor name shows who gave it.
      </p>
      <p>{REVIEW_NOTE}</p>
    </div>
  )
}
