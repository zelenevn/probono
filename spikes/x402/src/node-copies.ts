import { proto, Reader } from "@hiero-ledger/proto";

const NODE_ACCOUNT_ID_FIELD = 2;

export class TransactionRefusedError extends Error {
  constructor(
    readonly reason: string,
    message: string,
  ) {
    super(`${reason}: ${message}`);
  }
}

export type NodeCopy = {
  index: number;
  nodeAccountId: string;
  bodyBytes: Uint8Array;
};

function accountIdText(id: proto.IAccountID): string {
  return `${id.shardNum ?? 0}.${id.realmNum ?? 0}.${id.accountNum ?? 0}`;
}

function splitNodeAccountField(bodyBytes: Uint8Array): { rest: Uint8Array; nodeFieldCount: number } {
  const reader = Reader.create(bodyBytes);
  const kept: Uint8Array[] = [];
  let nodeFieldCount = 0;
  while (reader.pos < reader.len) {
    const start = reader.pos;
    const tag = reader.uint32();
    reader.skipType(tag & 7);
    if (tag >>> 3 === NODE_ACCOUNT_ID_FIELD) {
      nodeFieldCount += 1;
    } else {
      kept.push(bodyBytes.subarray(start, reader.pos));
    }
  }
  return { rest: Buffer.concat(kept), nodeFieldCount };
}

export function readNodeCopies(bytes: Uint8Array): NodeCopy[] {
  const entries = proto.TransactionList.decode(bytes).transactionList;
  if (entries.length === 0) {
    throw new TransactionRefusedError("not_a_transaction_list", "expected a serialised TransactionList with one entry per node");
  }
  return entries.map((entry, index) => {
    if (!entry.signedTransactionBytes?.length || entry.bodyBytes?.length || entry.sigMap) {
      throw new TransactionRefusedError("legacy_entry", `copy ${index} does not use signedTransactionBytes only`);
    }
    const bodyBytes = proto.SignedTransaction.decode(entry.signedTransactionBytes).bodyBytes;
    if (!bodyBytes?.length) {
      throw new TransactionRefusedError("missing_body", `copy ${index} has no body`);
    }
    const nodeAccountId = proto.TransactionBody.decode(bodyBytes).nodeAccountID;
    if (!nodeAccountId) {
      throw new TransactionRefusedError("missing_node_account", `copy ${index} names no node`);
    }
    return { index, nodeAccountId: accountIdText(nodeAccountId), bodyBytes };
  });
}

export function assertIdenticalNodeCopies(bytes: Uint8Array): NodeCopy[] {
  const copies = readNodeCopies(bytes);
  const seenNodes = new Set<string>();
  let reference: Uint8Array | undefined;
  for (const copy of copies) {
    if (seenNodes.has(copy.nodeAccountId)) {
      throw new TransactionRefusedError("duplicate_node", `copy ${copy.index} repeats node ${copy.nodeAccountId}`);
    }
    seenNodes.add(copy.nodeAccountId);
    const { rest, nodeFieldCount } = splitNodeAccountField(copy.bodyBytes);
    if (nodeFieldCount !== 1) {
      throw new TransactionRefusedError("node_field_count", `copy ${copy.index} sets the node ${nodeFieldCount} times`);
    }
    if (reference === undefined) {
      reference = rest;
    } else if (!Buffer.from(rest).equals(Buffer.from(reference))) {
      throw new TransactionRefusedError(
        "node_copies_differ",
        `copy ${copy.index} for node ${copy.nodeAccountId} differs from copy 0 in more than the node account`,
      );
    }
  }
  return copies;
}
