---
title: Coding agents
description: Connect OpenCode, AGY, or any MCP client to the same memory.
---

## Any MCP client

Most clients accept this configuration:

```json
{
  "mcpServers": {
    "foxhole-ctx": { "command": "ctx", "args": ["serve"] }
  }
}
```

If the client can't find `ctx`, use the full path to `cli/dist/cli.js` with `node` as the command.

Agents only use a tool when they are told to. Add this to your agent's rules:

```text
Call ctx_brief with the project namespace at the start of a session.
Call ctx_handoff before ending a session.
```

See [MCP tools](./04-mcp-tools.md) for all seven tools.

## OpenCode

```bash
node scripts/wire-opencode.mjs
```

This adds the plugin to `~/.config/opencode/opencode.json`. The plugin then:

- adds the project's context when a session starts and when it is compacted
- records tool runs, edited files, and errors
- writes a handoff when a session ends

The project is chosen from the folder you work in. To give OpenCode the `ctx_*` tools too, add the MCP server in the same file.

## AGY

```bash
mkdir -p ~/.gemini/config/plugins
ln -s ~/foxhole-ctx/integrations/agy ~/.gemini/config/plugins/foxhole-ctx
agy plugin validate --strict ~/foxhole-ctx/integrations/agy
```

The plugin includes the hooks, the MCP server, a rule, and a skill. It expects the checkout at `~/foxhole-ctx`. For any other location, set `FOXHOLE_CTX_ROOT`.

If the daemon is offline, AGY events wait in a local queue and are sent later.
