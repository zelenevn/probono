import { HBAR } from "./env.js";
import { runSingleKeyPayment } from "./single-key-payment.js";

const ONE_HUNDREDTH_HBAR_IN_TINYBARS = 1_000_000n;

await runSingleKeyPayment("step2-hbar", HBAR, ONE_HUNDREDTH_HBAR_IN_TINYBARS);
