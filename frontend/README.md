# Frontend: web app

Where people set agents up and watch them work. It must be **hosted publicly**: the ENS prize needs a live demo that resolves names with no hard-coded values.

**Owner:** Frontend engineer
**Stack:** TBD

## Views

- **Donor view:** write the mandate, fund the agent's account, see what it funded and which checks passed.
- **Lab view:** describe the task, review the agent's plan before it posts, watch spend.
- **Grant page:** request, funding decisions, live spend and receipts, each linked to HashScan.

## Reads from

- Indexer API (`backend/indexer`)
- ENS on Sepolia (names and records)

The UI must say that the donor agent cannot judge scientific merit.
