import { PublicKey, Transaction, TransferTransaction } from "@hiero-ledger/sdk";
import { assertIdenticalNodeCopies } from "./node-copies.js";

export type Movement = {
  account: string;
  token: string;
  amount: string;
  direction: "debit" | "credit";
};

export type TransactionInspection = {
  isTransferTransaction: boolean;
  transactionId: string;
  transactionIdAccount: string;
  validStart: string;
  validStartIso: string;
  validDurationSeconds: number;
  nodeAccountIds: string[];
  nodeCopyCount: number;
  maxTransactionFeeTinybars: string | null;
  memo: string;
  movements: Movement[];
  signedBy: string[];
  notSignedBy: string[];
  unknownSignerCount: number;
};

const HBAR_TOKEN = "HBAR";

function movement(account: string, token: string, signedAmount: bigint): Movement {
  return {
    account,
    token,
    amount: (signedAmount < 0n ? -signedAmount : signedAmount).toString(),
    direction: signedAmount < 0n ? "debit" : "credit",
  };
}

function hbarMovements(transfer: TransferTransaction): Movement[] {
  const movements: Movement[] = [];
  for (const [accountId, hbar] of transfer.hbarTransfers) {
    movements.push(movement(accountId.toString(), HBAR_TOKEN, BigInt(hbar.toTinybars().toString())));
  }
  return movements;
}

function tokenMovements(transfer: TransferTransaction): Movement[] {
  const movements: Movement[] = [];
  for (const [tokenId, accountAmounts] of transfer.tokenTransfers) {
    for (const [accountId, amount] of accountAmounts) {
      movements.push(movement(accountId.toString(), tokenId.toString(), BigInt(amount.toString())));
    }
  }
  return movements;
}

function hasSignedEveryNodeBody(key: PublicKey, transaction: Transaction): boolean {
  return key.verifyTransaction(transaction);
}

function signaturePrefixes(transaction: Transaction): Set<string> {
  const prefixes = new Set<string>();
  for (const perKey of transaction.getSignatures().values()) {
    for (const perTransaction of perKey.values()) {
      for (const publicKey of perTransaction.keys()) {
        prefixes.add(publicKey.toStringRaw());
      }
    }
  }
  return prefixes;
}

export function inspectTransactionBytes(
  bytes: Uint8Array,
  namedKeys: Record<string, PublicKey>,
): TransactionInspection {
  const copies = assertIdenticalNodeCopies(bytes);
  const transaction = Transaction.fromBytes(bytes);
  const transactionId = transaction.transactionId;
  if (!transactionId?.accountId || !transactionId.validStart) {
    throw new Error("transaction has no transaction ID");
  }
  const validStart = transactionId.validStart;
  const movements =
    transaction instanceof TransferTransaction ? [...hbarMovements(transaction), ...tokenMovements(transaction)] : [];
  const signedBy = Object.entries(namedKeys)
    .filter(([, key]) => hasSignedEveryNodeBody(key, transaction))
    .map(([name]) => name);
  const known = new Set(Object.values(namedKeys).map((key) => key.toStringRaw()));
  const unknownSignerCount = [...signaturePrefixes(transaction)].filter((raw) => !known.has(raw)).length;
  return {
    isTransferTransaction: transaction instanceof TransferTransaction,
    transactionId: transactionId.toString(),
    transactionIdAccount: transactionId.accountId.toString(),
    validStart: `${validStart.seconds.toString()}.${validStart.nanos.toString().padStart(9, "0")}`,
    validStartIso: validStart.toDate().toISOString(),
    validDurationSeconds: transaction.transactionValidDuration,
    nodeAccountIds: copies.map((copy) => copy.nodeAccountId),
    nodeCopyCount: copies.length,
    maxTransactionFeeTinybars: transaction.maxTransactionFee?.toTinybars().toString() ?? null,
    memo: transaction.transactionMemo,
    movements,
    signedBy,
    notSignedBy: Object.keys(namedKeys).filter((name) => !signedBy.includes(name)),
    unknownSignerCount,
  };
}
