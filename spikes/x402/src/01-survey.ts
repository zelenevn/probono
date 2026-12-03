import { HOSTED_FACILITATORS, fetchSupported, hederaTestnetKind } from "./facilitator.js";

const results = [];
for (const facilitator of HOSTED_FACILITATORS) {
  try {
    const { kinds } = await fetchSupported(facilitator.url);
    const kind = hederaTestnetKind(kinds);
    results.push({
      facilitator: facilitator.name,
      url: facilitator.url,
      hederaTestnet: Boolean(kind),
      feePayer: kind?.extra?.feePayer ?? null,
      extra: kind?.extra ?? null,
    });
  } catch (error) {
    results.push({ facilitator: facilitator.name, url: facilitator.url, error: String(error) });
  }
}

console.log(JSON.stringify(results, null, 2));
const chosen = results.find((result) => "hederaTestnet" in result && result.hederaTestnet);
console.log(chosen ? `chosen: ${chosen.facilitator} (${chosen.url}) feePayer=${chosen.feePayer}` : "no facilitator lists hedera:testnet");
