import {
  AccountCreateTransaction,
  AccountId,
  Client,
  Hbar,
  KeyList,
  PrivateKey,
  TokenAssociateTransaction,
  TokenId,
  TransferTransaction,
} from "@hiero-ledger/sdk";
import { MIRROR_URL, operator, optionalEnv, saveSpikeEnv, usdcTokenId } from "./env.js";
import { confirmOnMirror } from "./mirror.js";
import { assertAssociated, tokenBalance } from "./token-association.js";
import { loadGrant } from "./grant-payment.js";

const GRANT_HBAR = new Hbar(1);
const GRANT_USDC = 200_000n;

const hbarOnly = process.argv.includes("--hbar-only");
const payer = await operator();
const token = usdcTokenId();
const client = Client.forTestnet().setOperator(payer.id, payer.key);

async function createThresholdAccount(): Promise<string> {
  const lab = PrivateKey.generateED25519();
  const policy = PrivateKey.generateED25519();
  const refund = PrivateKey.generateED25519();
  const thresholdKey = new KeyList([lab.publicKey, policy.publicKey, refund.publicKey], 2);
  const created = await new AccountCreateTransaction()
    .setKeyWithoutAlias(thresholdKey)
    .setInitialBalance(GRANT_HBAR)
    .execute(client);
  const accountId = (await created.getReceipt(client)).accountId!.toString();
  saveSpikeEnv({
    GRANT_ACCOUNT_ID: accountId,
    GRANT_LAB_KEY: lab.toStringDer(),
    GRANT_POLICY_KEY: policy.toStringDer(),
    GRANT_REFUND_KEY: refund.toStringDer(),
  });
  console.log(`created grant account ${accountId} with 2-of-3 KeyList [lab, policy, refund]; keys saved to .env.spike`);
  console.log(`public keys lab=${lab.publicKey.toStringRaw()} policy=${policy.publicKey.toStringRaw()} refund=${refund.publicKey.toStringRaw()}`);
  await confirmOnMirror("step4-create", created.transactionId.toString());
  return accountId;
}

async function associateUsdc(accountId: string, lab: PrivateKey, policy: PrivateKey): Promise<void> {
  const associate = new TokenAssociateTransaction()
    .setAccountId(AccountId.fromString(accountId))
    .setTokenIds([TokenId.fromString(token)])
    .freezeWith(client);
  await associate.sign(lab);
  await associate.sign(policy);
  const associated = await associate.execute(client);
  await associated.getReceipt(client);
  await confirmOnMirror("step4-associate", associated.transactionId.toString());
}

async function fundUsdc(grantAccountId: string): Promise<void> {
  const balance = (await tokenBalance(grantAccountId, token)) ?? 0n;
  if (balance >= GRANT_USDC) {
    return;
  }
  const funded = await new TransferTransaction()
    .addTokenTransfer(TokenId.fromString(token), AccountId.fromString(payer.id), -GRANT_USDC)
    .addTokenTransfer(TokenId.fromString(token), AccountId.fromString(grantAccountId), GRANT_USDC)
    .execute(client);
  await funded.getReceipt(client);
  await confirmOnMirror("step4-fund-usdc", funded.transactionId.toString());
}

try {
  const grantAccountId = optionalEnv("GRANT_ACCOUNT_ID") ?? (await createThresholdAccount());
  if (hbarOnly) {
    console.log("--hbar-only: skipping USDC association and transfer");
  } else {
    const grant = loadGrant();
    if ((await tokenBalance(grantAccountId, token)) === null) {
      await associateUsdc(grantAccountId, grant.keys.lab, grant.keys.policy);
    }
    await assertAssociated(grantAccountId, token);
    await fundUsdc(grantAccountId);
  }
  const account = (await (await fetch(`${MIRROR_URL}/api/v1/accounts/${grantAccountId}`)).json()) as {
    key: unknown;
    balance: { balance: number };
  };
  console.log(`grant account ${grantAccountId} key on mirror: ${JSON.stringify(account.key)}`);
  console.log(`grant account HBAR tinybars ${account.balance.balance}, USDC units ${await tokenBalance(grantAccountId, token)}`);
} finally {
  client.close();
}
