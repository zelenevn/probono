import { MIRROR_URL } from "./env.js";

type AccountTokens = { tokens: { token_id: string; balance: number }[] };
type AccountSummary = { max_automatic_token_associations: number };

export async function tokenBalance(accountId: string, tokenId: string): Promise<bigint | null> {
  const response = await fetch(`${MIRROR_URL}/api/v1/accounts/${accountId}/tokens?token.id=${tokenId}`);
  const body = (await response.json()) as AccountTokens;
  const relation = body.tokens?.[0];
  return relation ? BigInt(relation.balance) : null;
}

export async function canReceiveToken(accountId: string, tokenId: string): Promise<boolean> {
  if ((await tokenBalance(accountId, tokenId)) !== null) {
    return true;
  }
  const response = await fetch(`${MIRROR_URL}/api/v1/accounts/${accountId}`);
  const account = (await response.json()) as AccountSummary;
  return account.max_automatic_token_associations === -1;
}

export async function assertAssociated(accountId: string, tokenId: string): Promise<void> {
  for (let attempt = 0; attempt < 10; attempt += 1) {
    if (await canReceiveToken(accountId, tokenId)) {
      console.log(`${accountId} can hold ${tokenId} (balance ${(await tokenBalance(accountId, tokenId)) ?? "auto-association"})`);
      return;
    }
    await new Promise((done) => setTimeout(done, 2_000));
  }
  throw new Error(`${accountId} is not associated with ${tokenId}`);
}
