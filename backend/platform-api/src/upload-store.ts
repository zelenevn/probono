import type { SpentNonce } from './nonces.ts'

export type Kind = 'spec' | 'report'

export const MAX_UPLOAD_BYTES = 1024 * 1024

export type UploadStore = {
  write(kind: Kind, grantId: string, bytes: Uint8Array, spent?: SpentNonce): Promise<void>
  read(kind: Kind, grantId: string): Promise<Buffer | null>
}
