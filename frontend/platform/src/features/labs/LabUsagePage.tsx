import { useParams } from 'react-router'
import { PageHeader } from '../../shared/PageHeader'

export function LabUsagePage() {
  const { ensName = '' } = useParams()
  return (
    <PageHeader
      title={ensName}
      lede="Grants, reserved, spent and refunded amounts, and calls per provider and model. Waiting on the indexer usage endpoint."
    />
  )
}
