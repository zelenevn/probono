import { Link } from 'react-router'
import { PageHeader } from '../shared/PageHeader'

export function NotFoundPage() {
  return (
    <PageHeader title="Page not found" lede="This address doesn't match any grant, lab or page.">
      <Link to="/">Back to grants</Link>
    </PageHeader>
  )
}
