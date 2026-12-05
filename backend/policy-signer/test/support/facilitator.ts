import { type PrivateKey, Transaction } from '@hiero-ledger/sdk'
import { config } from '@probono/shared'

export async function facilitator(
  path: '/verify' | '/settle',
  transaction: string,
  amount: bigint,
  payTo: string,
) {
  const requirements = {
    scheme: 'exact',
    network: 'hedera:testnet',
    asset: config.usdc.tokenId,
    amount: amount.toString(),
    payTo,
    maxTimeoutSeconds: 60,
    extra: { feePayer: config.facilitator.feePayer },
  }
  const paymentPayload = {
    x402Version: 2,
    resource: {
      url: 'probono://signer-network-test',
      description: 'policy signer network test',
      mimeType: 'application/json',
    },
    accepted: requirements,
    payload: { transaction },
  }
  const response = await fetch(`${config.facilitator.url}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ x402Version: 2, paymentPayload, paymentRequirements: requirements }),
    signal: AbortSignal.timeout(60_000),
  })
  return { status: response.status, body: await response.json() }
}

export async function countersign(base64: string, key: PrivateKey): Promise<string> {
  const transaction = Transaction.fromBytes(Buffer.from(base64, 'base64'))
  const signed = await transaction.sign(key)
  return Buffer.from(signed.toBytes()).toString('base64')
}
