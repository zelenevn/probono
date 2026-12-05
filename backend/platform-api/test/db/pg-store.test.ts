import { migrate } from '../../src/database.ts'
import { PgStore } from '../../src/pg-store.ts'
import { describeStores } from '../support/store-contract.ts'
import { freshDatabase } from './database.ts'

describeStores('postgres', async () => {
  const database = await freshDatabase()
  await migrate(database.sql)
  const store = new PgStore(database.sql)
  return { applications: store, nonces: store, uploads: store, close: database.drop }
})
