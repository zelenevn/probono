import { operator, requireEnv, usdcTokenId } from "./env.js";
import { assertAssociated } from "./token-association.js";
import { runSingleKeyPayment } from "./single-key-payment.js";

const ONE_CENT_USDC = 10_000n;

const token = usdcTokenId();
await assertAssociated((await operator()).id, token);
await assertAssociated(requireEnv("PROVIDER_ACCOUNT_ID"), token);
await runSingleKeyPayment("step3-usdc", token, ONE_CENT_USDC);
