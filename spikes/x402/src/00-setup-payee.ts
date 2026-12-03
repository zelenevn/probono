import { AccountCreateTransaction, Client, Hbar, PrivateKey } from "@hiero-ledger/sdk";
import { operator, optionalEnv, saveSpikeEnv, usdcTokenId } from "./env.js";
import { confirmOnMirror } from "./mirror.js";
import { assertAssociated } from "./token-association.js";

const existing = optionalEnv("PROVIDER_ACCOUNT_ID");
if (existing) {
  console.log(`PROVIDER_ACCOUNT_ID already set to ${existing}; nothing to create`);
  await assertAssociated(existing, usdcTokenId());
} else {
  const payer = await operator();
  const client = Client.forTestnet().setOperator(payer.id, payer.key);
  try {
    const payeeKey = PrivateKey.generateED25519();
    const response = await new AccountCreateTransaction()
      .setKeyWithoutAlias(payeeKey.publicKey)
      .setInitialBalance(new Hbar(1))
      .setMaxAutomaticTokenAssociations(-1)
      .execute(client);
    const receipt = await response.getReceipt(client);
    const payeeId = receipt.accountId!.toString();
    saveSpikeEnv({ PROVIDER_ACCOUNT_ID: payeeId, PROVIDER_ACCOUNT_KEY: payeeKey.toStringDer() });
    console.log(`created payee ${payeeId} with unlimited auto-association; key saved to .env.spike`);
    await confirmOnMirror("setup-payee", response.transactionId.toString());
  } finally {
    client.close();
  }
}
