import {
  AccountCreateTransaction,
  AccountId,
  Client,
  Hbar,
  PrivateKey,
  TokenId,
  TransactionId,
  TransferTransaction,
} from "@hiero-ledger/sdk";
import { createClientHederaSigner } from "@x402/hedera";
import { NETWORK, operator, optionalEnv, requireEnv, saveSpikeEnv, usdcTokenId } from "./env.js";
import { chooseFacilitator } from "./facilitator.js";
import { loadGrant } from "./grant-payment.js";
import { confirmOnMirror } from "./mirror.js";
import { payThroughStubServer } from "./pay-through-server.js";
import { cosignTransactionBytes } from "./policy-cosigner.js";

const ONE_CENT_USDC = 10_000n;

const payer = await operator();
const client = Client.forTestnet().setOperator(payer.id, payer.key);

async function spendAccount(): Promise<{ id: string; key: PrivateKey }> {
  const existing = optionalEnv("SPEND_ACCOUNT_ID");
  if (existing) {
    return { id: existing, key: PrivateKey.fromStringDer(requireEnv("SPEND_ACCOUNT_KEY")) };
  }
  const key = PrivateKey.generateED25519();
  const created = await new AccountCreateTransaction()
    .setKeyWithoutAlias(key.publicKey)
    .setInitialBalance(new Hbar(0))
    .setMaxAutomaticTokenAssociations(-1)
    .execute(client);
  const id = (await created.getReceipt(client)).accountId!.toString();
  saveSpikeEnv({ SPEND_ACCOUNT_ID: id, SPEND_ACCOUNT_KEY: key.toStringDer() });
  await confirmOnMirror("fallback-create-spend", created.transactionId.toString());
  return { id, key };
}

async function topUpFromGrant(grantId: string, spendId: string, amount: bigint): Promise<string> {
  const grant = loadGrant();
  const token = TokenId.fromString(usdcTokenId());
  const topUp = new TransferTransaction()
    .addTokenTransfer(token, AccountId.fromString(grantId), -amount)
    .addTokenTransfer(token, AccountId.fromString(spendId), amount)
    .setTransactionId(TransactionId.generate(AccountId.fromString(payer.id)))
    .freezeWith(client);
  const labBytes = (await topUp.sign(grant.keys.lab)).toBytes();
  const cosigned = await cosignTransactionBytes(labBytes, grant.keys.policy);
  const response = await TransferTransaction.fromBytes(cosigned).execute(client);
  await response.getReceipt(client);
  return response.transactionId.toString();
}

try {
  const grant = loadGrant();
  const spend = await spendAccount();
  const facilitator = await chooseFacilitator();
  const started = performance.now();
  const topUpId = await topUpFromGrant(grant.accountId, spend.id, ONE_CENT_USDC);
  const toppedUpAt = performance.now();
  await confirmOnMirror("fallback-topup", topUpId);
  const signer = createClientHederaSigner(spend.id, spend.key, { network: NETWORK });
  const paidStartedAt = performance.now();
  const payment = await payThroughStubServer({
    label: "fallback-pay",
    facilitatorUrl: facilitator.url,
    payTo: requireEnv("PROVIDER_ACCOUNT_ID"),
    asset: usdcTokenId(),
    amount: ONE_CENT_USDC,
    signer,
  });
  console.log(
    `[fallback] top-up receipt ${(toppedUpAt - started).toFixed(0)} ms (extra time added), ` +
      `x402 payment ${payment.elapsedMs.toFixed(0)} ms, total ${(performance.now() - started).toFixed(0)} ms incl. mirror waits; ` +
      `payment started ${(paidStartedAt - started).toFixed(0)} ms after top-up began`,
  );
  console.log(`[fallback] RESULT top-up ${topUpId}, payment ${payment.transactionId}`);
} finally {
  client.close();
}
