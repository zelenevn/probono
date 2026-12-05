import {
  MemoryApplicationStore,
  MemoryNonceBook,
  MemoryUploadStore,
} from '../../src/memory-store.ts'
import { describeStores } from '../support/store-contract.ts'

describeStores('memory', async () => {
  const nonces = new MemoryNonceBook()
  return {
    applications: new MemoryApplicationStore(nonces),
    nonces,
    uploads: new MemoryUploadStore(nonces),
    close: async () => undefined,
  }
})
