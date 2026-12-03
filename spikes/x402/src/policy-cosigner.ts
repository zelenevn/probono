import { PrivateKey, Transaction } from "@hiero-ledger/sdk";

export async function cosignTransactionBytes(bytes: Uint8Array, signingKey: PrivateKey): Promise<Uint8Array> {
  const transaction = Transaction.fromBytes(bytes);
  const signed = await transaction.sign(signingKey);
  return signed.toBytes();
}
