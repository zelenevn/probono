import { useParams } from 'react-router'
import { PageHeader } from '../../shared/PageHeader'

export function DecisionPage() {
  const { decisionId = '' } = useParams()
  return <PageHeader title="Swap decision" lede={<span className="mono">{decisionId}</span>} />
}
