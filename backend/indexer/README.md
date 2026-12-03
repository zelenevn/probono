# Indexer and API

Turns public ledger data into the state the app and agents read. It has no authority: anyone can recompute it.

- **Sources:** HCS topic messages, grant-account balances and transfers (Mirror Node REST).
- **Grant state:** requested, funded, active, closed, refunded.
- **Ledgers:** contributions per donor, spend vs budget, receipt matching (flag transfers without exactly one receipt).
- **Provider scores:** replay `audit.result` through the public formula.
