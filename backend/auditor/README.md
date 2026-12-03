# Auditor

Re-runs a random sample of real paid calls on reference weights and keeps a public provider rating.

## Responsibilities

- Receive drawn calls from the lab plugin, check them against the receipt hashes.
- Re-run with the same seed, compare (exact match for the demo).
- Post `audit.result`; on score below 40, post `provider.delisted` and trigger ENS revocation.

Rating: start 60, +1 per pass (max 100), -20 per confirmed failure. See the architecture doc for tiers.
