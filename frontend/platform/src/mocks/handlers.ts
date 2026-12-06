import { handlers as applications } from '../features/applications/mocks'
import { handlers as connect } from '../features/connect/mocks'
import { handlers as decisions } from '../features/decisions/mocks'
import { handlers as donor } from '../features/donor/mocks'
import { handlers as funding } from '../features/funding/mocks'
import { handlers as grants } from '../features/grants/mocks'
import { handlers as labs } from '../features/labs/mocks'
import { handlers as providers } from '../features/providers/mocks'
import { handlers as workspace } from '../features/workspace/mocks'
import { handlers as platform } from '../integrations/mocks'

// Each feature owns its sample responses in features/<name>/mocks.ts.
export const handlers = [
  ...platform,
  ...applications,
  ...connect,
  ...grants,
  ...providers,
  ...labs,
  ...donor,
  ...decisions,
  ...funding,
  ...workspace,
]
