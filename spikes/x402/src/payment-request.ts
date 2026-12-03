import { AccountId, Client, Hbar, TokenId, TransactionId, TransferTransaction } from "@hiero-ledger/sdk";

export const HBAR_ASSET = "0.0.0";

export type PaymentRequest = {
  grantAccountId: string;
  payTo: string;
  amount: bigint;
  asset: string;
  feePayer: string;
};

export type TransactionFrame = {
  transactionId: TransactionId;
  nodeAccountIds: AccountId[];
};

export function buildFrozenTransfer(request: PaymentRequest, client: Client, frame?: TransactionFrame): TransferTransaction {
  if (request.amount <= 0n) {
    throw new Error("amount must be positive");
  }
  const payer = AccountId.fromString(request.grantAccountId);
  const payTo = AccountId.fromString(request.payTo);
  const transfer = new TransferTransaction();
  if (request.asset === HBAR_ASSET) {
    transfer.addHbarTransfer(payer, Hbar.fromTinybars((-request.amount).toString()));
    transfer.addHbarTransfer(payTo, Hbar.fromTinybars(request.amount.toString()));
  } else {
    const tokenId = TokenId.fromString(request.asset);
    transfer.addTokenTransfer(tokenId, payer, -request.amount);
    transfer.addTokenTransfer(tokenId, payTo, request.amount);
  }
  if (frame) {
    transfer.setTransactionId(frame.transactionId);
    transfer.setNodeAccountIds(frame.nodeAccountIds);
  } else {
    transfer.setTransactionId(TransactionId.generate(AccountId.fromString(request.feePayer)));
  }
  return transfer.freezeWith(client);
}
