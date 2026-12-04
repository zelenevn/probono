import { AccountId, Client, Hbar, NftId, PrivateKey, Timestamp, TokenId, TransactionId, TransferTransaction } from "@hiero-ledger/sdk";
import { countersignAsLab } from "./lab-countersign.js";
import { TransactionRefusedError } from "./node-copies.js";
import type { PaymentRequest } from "./payment-request.js";
import { buildAndSignAsPolicy } from "./policy-builder.js";

const ONE_DAY_MS = 86_400_000;
const ATTACKER = "0.0.9999999";
const SOME_NFT = new NftId(TokenId.fromString("0.0.5555"), 1);

const keys = { lab: PrivateKey.generateED25519(), policy: PrivateKey.generateED25519(), refund: PrivateKey.generateED25519() };
const grantKeys = { lab: keys.lab.publicKey, policy: keys.policy.publicKey, refund: keys.refund.publicKey };
const request: PaymentRequest = {
  grantAccountId: "0.0.1001",
  payTo: "0.0.1002",
  amount: 1_000_000n,
  asset: "0.0.0",
  feePayer: "0.0.7162784",
};
const client = Client.forTestnet();

function honestTransfer(transactionId = TransactionId.generate(AccountId.fromString(request.feePayer))): TransferTransaction {
  return new TransferTransaction()
    .addHbarTransfer(request.grantAccountId, Hbar.fromTinybars(-1_000_000))
    .addHbarTransfer(request.payTo, Hbar.fromTinybars(1_000_000))
    .setTransactionId(transactionId);
}

async function signedByPolicy(transfer: TransferTransaction): Promise<Uint8Array> {
  return (await transfer.freezeWith(client).sign(keys.policy)).toBytes();
}

const cases: { name: string; bytes: Uint8Array; expected: string | "accepted" }[] = [
  { name: "control: honest policy-built payment", bytes: await buildAndSignAsPolicy(request, keys.policy, client), expected: "accepted" },
  {
    name: "extra NFT transfer out of the grant",
    bytes: await signedByPolicy(honestTransfer().addNftTransfer(SOME_NFT, request.grantAccountId, ATTACKER)),
    expected: "body_mismatch",
  },
  {
    name: "debit marked as an approved (allowance) transfer",
    bytes: await signedByPolicy(
      new TransferTransaction()
        .addApprovedHbarTransfer(request.grantAccountId, Hbar.fromTinybars(-1_000_000))
        .addHbarTransfer(request.payTo, Hbar.fromTinybars(1_000_000))
        .setTransactionId(TransactionId.generate(AccountId.fromString(request.feePayer))),
    ),
    expected: "body_mismatch",
  },
  {
    name: "valid start one day in the future",
    bytes: await signedByPolicy(
      honestTransfer(TransactionId.withValidStart(AccountId.fromString(request.feePayer), Timestamp.fromDate(new Date(Date.now() + ONE_DAY_MS)))),
    ),
    expected: "valid_start_in_future",
  },
  {
    name: "fee payer is not the facilitator",
    bytes: await signedByPolicy(honestTransfer(TransactionId.generate(AccountId.fromString(ATTACKER)))),
    expected: "fee_payer_mismatch",
  },
  {
    name: "max fee 1000 HBAR and a memo",
    bytes: await signedByPolicy(honestTransfer().setMaxTransactionFee(new Hbar(1000)).setTransactionMemo("anything")),
    expected: "body_mismatch",
  },
];

async function outcome(bytes: Uint8Array): Promise<string> {
  try {
    await countersignAsLab(bytes, request, grantKeys, keys.lab, client);
    return "accepted";
  } catch (error) {
    return error instanceof TransactionRefusedError ? error.reason : `unexpected error: ${(error as Error).message}`;
  }
}

let failures = 0;
for (const testCase of cases) {
  const actual = await outcome(testCase.bytes);
  const correct = actual === testCase.expected;
  failures += correct ? 0 : 1;
  console.log(`[lab-refusals] ${testCase.name}: expected ${testCase.expected}, got ${actual} ${correct ? "OK" : "WRONG"}`);
}
client.close();
console.log(failures === 0 ? "[lab-refusals] RESULT: all cases as expected" : `[lab-refusals] RESULT: ${failures} case(s) wrong`);
process.exit(failures === 0 ? 0 : 1);
