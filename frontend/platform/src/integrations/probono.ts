import { z } from 'zod'
// The repository's shared network config, read at build time. Imported as plain JSON rather than
// through @probono/shared, which needs its own build step (packages/shared/README.md).
import raw from '../../../../packages/shared/config/probono.json'

const entityId = z.string().regex(/^0\.0\.\d+$/)

const schema = z.object({
  network: z.string(),
  mirrorNodeUrl: z.url(),
  topics: z.object({
    requests: z.object({ id: entityId, memo: z.string() }),
    receipts: z.object({ id: entityId, memo: z.string() }),
  }),
  usdc: z.object({ tokenId: entityId, decimals: z.number().int().nonnegative() }),
})

const parsed = schema.parse(raw)

export const probono = { ...parsed, mirrorNodeUrl: parsed.mirrorNodeUrl.replace(/\/$/, '') }
