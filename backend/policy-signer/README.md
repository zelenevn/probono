# Policy signer

Enforces spending rules. Holds the policy key and the refund key. If it is down, spending stops.

## Responsibilities

- **Open a grant:** create the grant account with a 2-of-3 key and associate USDC.
- **Co-sign:** decode the transaction bytes itself and check:
  1. The grant is funded and not expired.
  2. One debit from the grant account, one credit, in USDC.
  3. The credited account matches the provider's ENS record under `providers`.
  4. Within the per-call cap and total budget.
- **Log:** write `policy.decision` to the receipt log, approved or not.
- **Audit draw:** publish the seed hash at epoch start, reveal at the end (`audit.epoch`).
- **Refund:** at expiry or missed funding deadline, refund donors pro rata, post `grant.closed`.
