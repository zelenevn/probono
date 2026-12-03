# Codex plugin

Thin wrapper that loads the grant tools MCP server into Codex.

Known risk: MCP tool calls may be cancelled under `codex exec` unless approvals are bypassed (risk 4). Fallback: run the donor agent on Claude Code.
