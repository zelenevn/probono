# Grant tools MCP server

One MCP server exposing lab, donor and provider tools. Holds the agent's Hedera key on the user's own machine.

`paid_call` runs the whole payment sequence: unpaid call → 402 quote → signed transfer → co-sign request → paid retry.
