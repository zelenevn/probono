# ENS namespace

**Owner:** Frontend engineer
**Network:** Ethereum Sepolia, ENSv2

ENS names identify every party, and the `providers` namespace is the payee allowlist.

## Structure

```
<parent>.eth
├── labs.<parent>.eth
├── donors.<parent>.eth
└── providers.<parent>.eth
```

## Records

| Record | Where | Holds |
| --- | --- | --- |
| `hedera.account` | all subnames | Hedera account ID |
| `payment-preference` (ENSIP-31) | providers | Asset and chain to be paid in |
| `agent-endpoint[<protocol>]` (ENSIP-26) | providers | Inference endpoint |
| `models` | providers | Manifest link |
| `agent-context` (ENSIP-26) | all | What the agent does |

Providers get a delegated role to edit only their own endpoint, manifest and payment records. Revoking a name delists a provider.

Check the ENSv2 deployment list on Sepolia first (risk 7).
