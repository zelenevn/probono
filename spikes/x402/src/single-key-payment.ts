import { createClientHederaSigner } from "@x402/hedera";
import { NETWORK, operator, requireEnv } from "./env.js";
import { chooseFacilitator } from "./facilitator.js";
import { payThroughStubServer } from "./pay-through-server.js";

export async function runSingleKeyPayment(label: string, asset: string, amount: bigint): Promise<void> {
  const payer = await operator();
  const payTo = requireEnv("PROVIDER_ACCOUNT_ID");
  const facilitator = await chooseFacilitator();
  console.log(`[${label}] facilitator ${facilitator.url} feePayer=${facilitator.feePayer}`);
  console.log(`[${label}] payer ${payer.id} -> payTo ${payTo}, asset ${asset}, amount ${amount}`);
  const signer = createClientHederaSigner(payer.id, payer.key, { network: NETWORK });
  await payThroughStubServer({ label, facilitatorUrl: facilitator.url, payTo, asset, amount, signer });
}
