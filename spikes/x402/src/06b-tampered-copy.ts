import { PrivateKey, Transaction } from "@hiero-ledger/sdk";
import { proto } from "@hiero-ledger/proto";
import Long from "long";
import { HBAR, optionalEnv } from "./env.js";
import { exactRequirements } from "./facilitator.js";
import { buildUnsignedPayment, loadGrant, publicKeysOf, type GrantKeys } from "./grant-payment.js";
import { inspectTransactionBytes } from "./inspect.js";
import { TransactionRefusedError } from "./node-copies.js";
import { cosignTransactionBytes } from "./policy-cosigner.js";

const TAMPERED_COPY = 3;
const ATTACKER_ACCOUNT_NUM = 9_999_999;
const ATTACKER_ACCOUNT = { shardNum: Long.ZERO, realmNum: Long.ZERO, accountNum: Long.fromNumber(ATTACKER_ACCOUNT_NUM) };
const PRICE_TINYBARS = 1_000_000;
const UNKNOWN_FIELD_TAG_AND_VALUE = Uint8Array.from([0xc0, 0x3e, 0x01]);

type BodyRewrite = (bodyBytes: Uint8Array) => Uint8Array;

function grantOrThrowaway(): { accountId: string; keys: GrantKeys; payTo: string } {
  if (optionalEnv("GRANT_ACCOUNT_ID")) {
    return { ...loadGrant(), payTo: optionalEnv("PROVIDER_ACCOUNT_ID") ?? "0.0.1002" };
  }
  return {
    accountId: "0.0.1001",
    keys: { lab: PrivateKey.generateED25519(), policy: PrivateKey.generateED25519(), refund: PrivateKey.generateED25519() },
    payTo: "0.0.1002",
  };
}

function rewriteTransfers(mutate: (amounts: proto.IAccountAmount[]) => void): BodyRewrite {
  return (bodyBytes) => {
    const body = proto.TransactionBody.decode(bodyBytes);
    mutate(body.cryptoTransfer!.transfers!.accountAmounts!);
    return proto.TransactionBody.encode(body).finish();
  };
}

const swapPayee = rewriteTransfers((amounts) => {
  const credit = amounts.find((entry) => Number(entry.amount) > 0)!;
  credit.accountID = ATTACKER_ACCOUNT;
});

const raiseAmount = rewriteTransfers((amounts) => {
  for (const entry of amounts) {
    entry.amount = Long.fromValue(entry.amount!).multiply(10);
  }
});

const appendUnknownField: BodyRewrite = (bodyBytes) => Buffer.concat([bodyBytes, UNKNOWN_FIELD_TAG_AND_VALUE]);

function tamperOneCopy(bytes: Uint8Array, copyIndex: number, rewrite: BodyRewrite, signer: PrivateKey): Uint8Array {
  const list = proto.TransactionList.decode(bytes);
  const entry = list.transactionList[copyIndex];
  const signed = proto.SignedTransaction.decode(entry.signedTransactionBytes!);
  const bodyBytes = rewrite(signed.bodyBytes!);
  const signature = signer.sign(bodyBytes);
  entry.signedTransactionBytes = proto.SignedTransaction.encode({
    bodyBytes,
    sigMap: { sigPair: [{ pubKeyPrefix: signer.publicKey.toBytesRaw(), ed25519: signature }] },
  }).finish();
  return proto.TransactionList.encode(list).finish();
}

function describeCopy(bytes: Uint8Array, copyIndex: number): string {
  const entry = proto.TransactionList.decode(bytes).transactionList[copyIndex];
  const body = proto.TransactionBody.decode(proto.SignedTransaction.decode(entry.signedTransactionBytes!).bodyBytes!);
  const node = body.nodeAccountID!.accountNum;
  const moves = body.cryptoTransfer!.transfers!.accountAmounts!.map(
    (entry) => `0.0.${entry.accountID!.accountNum} ${Number(entry.amount) > 0 ? "+" : ""}${entry.amount}`,
  );
  return `node 0.0.${node}: ${moves.join(", ")}`;
}

function outcome(action: () => unknown): string {
  try {
    action();
    return "accepted";
  } catch (error) {
    return `refused (${error instanceof TransactionRefusedError ? error.reason : (error as Error).message})`;
  }
}

async function cosignOutcome(bytes: Uint8Array, key: PrivateKey): Promise<string> {
  try {
    await cosignTransactionBytes(bytes, key);
    return "signed";
  } catch (error) {
    return `refused (${(error as Error).message})`;
  }
}

const grant = grantOrThrowaway();
const namedKeys = publicKeysOf(grant.keys);
const requirements = exactRequirements({ asset: HBAR, amount: BigInt(PRICE_TINYBARS), payTo: grant.payTo, feePayer: "0.0.7162784" });
const labSigned = (await buildUnsignedPayment(grant.accountId, requirements).sign(grant.keys.lab)).toBytes();

const cases: { name: string; bytes: Uint8Array; mustRefuse: boolean }[] = [
  { name: "control, untampered", bytes: labSigned, mustRefuse: false },
  { name: `copy ${TAMPERED_COPY}: payee swapped`, bytes: tamperOneCopy(labSigned, TAMPERED_COPY, swapPayee, grant.keys.lab), mustRefuse: true },
  { name: `copy ${TAMPERED_COPY}: amount x10`, bytes: tamperOneCopy(labSigned, TAMPERED_COPY, raiseAmount, grant.keys.lab), mustRefuse: true },
  { name: `copy ${TAMPERED_COPY}: unknown field appended`, bytes: tamperOneCopy(labSigned, TAMPERED_COPY, appendUnknownField, grant.keys.lab), mustRefuse: true },
];

console.log(`[step6b] payer ${grant.accountId}, payee ${grant.payTo}, price ${PRICE_TINYBARS} tinybars, attacker 0.0.${ATTACKER_ACCOUNT_NUM}; nothing is submitted`);
let failures = 0;
for (const testCase of cases) {
  const inspection = outcome(() => inspectTransactionBytes(testCase.bytes, namedKeys));
  const refused = inspection.startsWith("refused");
  const correct = refused === testCase.mustRefuse;
  failures += correct ? 0 : 1;
  console.log(`[step6b] ${testCase.name}`);
  console.log(`  copy 0 (a first-copy check sees): ${describeCopy(testCase.bytes, 0)}`);
  console.log(`  copy ${TAMPERED_COPY} (that node executes):    ${describeCopy(testCase.bytes, TAMPERED_COPY)}`);
  console.log(`  SDK Transaction.fromBytes:         ${outcome(() => Transaction.fromBytes(testCase.bytes))}`);
  console.log(`  policy co-sign without inspection: ${await cosignOutcome(testCase.bytes, grant.keys.policy)}`);
  console.log(`  inspectTransactionBytes:           ${inspection}  ${correct ? "OK" : "WRONG"}`);
}
console.log(failures === 0 ? "[step6b] RESULT: every tampered copy refused, control accepted" : `[step6b] RESULT: ${failures} case(s) wrong`);
process.exit(failures === 0 ? 0 : 1);
