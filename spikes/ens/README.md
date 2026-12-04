# Spike: ENSv2 records on Sepolia (T03)

Writes and reads an agent's text records on the operator's resolver for `probono.eth`, with no sub-registry and no resolver address in code. Results and the write procedure: [decision 0002](../../docs/decisions/0002-ens-v2-records.md).

## Read a record

```bash
cd spikes/ens
npm install
npm run read                                   # test.providers.probono.eth: hedera.account, status, agent-context
npm run read -- test.providers.probono.eth status
SEPOLIA_RPC_URL=https://… npm run read -- <name> <key>…
```

The script reads at a fixed block through viem's Universal Resolver and prints the resolver it found. Nothing is configured but the RPC URL.

## What was learned

- A record written on the parent's resolver for any `<label>.providers.probono.eth` resolves, even with no registry entry for that name.
- The deployed `PermissionedResolver` takes DNS-encoded names in its setters (`setText(bytes,string,string)`).
- Record events carry no readable name, so provider discovery needs an index record.
