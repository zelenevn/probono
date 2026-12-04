const sdkForm = /^(0\.0\.[1-9][0-9]*)@([0-9]{1,19})\.([0-9]{1,9})$/
const mirrorForm = /^(0\.0\.[1-9][0-9]*)-([0-9]{1,19})-([0-9]{9})$/

export function toMirrorTxId(sdkTxId: string): string {
  const match = sdkForm.exec(sdkTxId)
  if (!match) throw new Error(`not an SDK transaction id: ${sdkTxId}`)
  const [, account, seconds, nanos] = match
  return `${account}-${seconds}-${nanos?.padStart(9, '0')}`
}

export function toSdkTxId(mirrorTxId: string): string {
  const match = mirrorForm.exec(mirrorTxId)
  if (!match) throw new Error(`not a Mirror Node transaction id: ${mirrorTxId}`)
  const [, account, seconds, nanos] = match
  return `${account}@${seconds}.${nanos}`
}

export const entityIdPattern = /^0\.0\.[1-9][0-9]*$/
