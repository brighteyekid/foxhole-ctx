# foxhole-ctx

Universal local-first AI context layer connecting **Brave Browser** (ChatGPT, Claude, Gemini), **OpenCode**, **AGY**, and any **MCP** client through one local daemon and one shared SQLite (`WAL` + `FTS5`) database.

## Tested Environment Versions

- **Node.js:** `v22.23.4` (`>= 22`, ESM, TypeScript `strict: true`)
- **pnpm:** `12.21.0`
- **Brave Browser:** `156.1.98.63`
- **OpenCode:** `v2.4.5`
- **AGY CLI:** `1.5.31`

## Architecture

- **Storage (`~/.foxhole-ctx/context.db`):** Single SQLite database in `WAL` mode (`foreign_keys = ON`, `busy_timeout = 5000`) with separate tables for `projects`, `sessions`, `messages`, `memories`, `memory_sources`, `agent_events`, `handoffs`, `audit_logs`, and `retention_settings`, backed by 4 synchronized `FTS5` virtual tables.
- **Daemon (`http://127.0.0.1:4777`):** Loopback-only Fastify service managed by `systemd --user` (`foxhole-ctx.service`), enforcing Host validation, strict non-wildcard CORS, high-entropy bearer tokens, pairing codes, rate limits, and secret redaction. Includes the local inspection & conflict-resolution Dashboard at `http://127.0.0.1:4777/`.
- **MCP Server (`ctx serve`):** Stdio MCP server exposing 7 bounded tools: `ctx_brief`, `ctx_search`, `ctx_write`, `ctx_handoff`, `ctx_session`, `ctx_context`, `ctx_feedback`.
- **Brave Extension (`apps/brave-extension/dist`):** Manifest V3 extension with minimal permissions (`storage`, `activeTab`) and isolated adapters for ChatGPT, Claude, and Gemini.
- **OpenCode Plugin (`integrations/opencode-plugin/dist/index.js`):** Native OpenCode `v2.4.5` `{ id, setup }` plugin injecting bounded context at session start/compaction and capturing tool/file/handoff events.
- **AGY Plugin (`~/.gemini/config/plugins/foxhole-ctx`):** Native AGY `v1.5.31` plugin bundling `hooks.json` (`SessionStart`, `PostToolUse`, `Stop`), `mcp_config.json`, `rules/AGENTS.md`, and `skills/foxhole-ctx/SKILL.md`.

## Build & Test

```bash
cd /home/user/foxhole-ctx
pnpm install
pnpm run build
pnpm run typecheck
pnpm test
```

## MCP Client Configuration

```json
{
  "mcpServers": {
    "foxhole-ctx": {
      "command": "node",
      "args": ["/home/user/foxhole-ctx/cli/dist/cli.js", "serve"]
    }
  }
}
```

System prompt rule for agents:

> Always call `ctx_brief` with the active project namespace at session start, and call `ctx_handoff` before ending a session.

## Daemon & Persistence (`systemd --user`)

```bash
systemctl --user status foxhole-ctx.service
systemctl --user restart foxhole-ctx.service
ctx daemon status
ctx doctor
```

Dashboard URL: `http://127.0.0.1:4777/`

## Loading the Brave Extension

1. Open `brave://extensions` in Brave Browser.
2. Enable **Developer mode**.
3. Click **Load unpacked** and select `/home/user/foxhole-ctx/apps/brave-extension/dist`.
4. Generate a one-time pairing code via `ctx pair` (or click **Generate Brave Pair Code** in `http://127.0.0.1:4777/`).
5. Open the Foxhole extension popup, enter the code, click **Pair**, pick a namespace, and click **Capture Conversation** on ChatGPT, Claude, or Gemini.

## OpenCode Configuration (`~/.config/opencode/opencode.json`)

- MCP server registered as `foxhole-ctx` (`node /home/user/foxhole-ctx/cli/dist/cli.js serve`).
- Native plugin registered in `"plugins": ["/home/user/foxhole-ctx/integrations/opencode-plugin/dist/index.js"]`.

## AGY Configuration (`~/.gemini/config/plugins/foxhole-ctx`)

- Validated with `agy plugin validate --strict /home/user/foxhole-ctx/integrations/agy`.
- Installed/linked at `/home/user/.gemini/config/plugins/foxhole-ctx`.

## Backup, Restore & Troubleshooting

```bash
ctx backup                       # Online SQLite backup to ~/.foxhole-ctx/backups/
ctx restore /path/to/backup.db   # Verifies integrity and restores safely
ctx doctor                       # Checks DB, WAL, FTS5 sync, daemon, and integrations
```
