# foxhole-ctx

A local-first context layer that lets **Brave** (ChatGPT, Claude, Gemini), **OpenCode**, **AGY**, and any **MCP** client share one memory. Everything goes through a daemon on your own machine into one SQLite database. Nothing is sent to a server.

[![CI](https://github.com/brighteyekid/foxhole-ctx/actions/workflows/ci.yml/badge.svg)](https://github.com/brighteyekid/foxhole-ctx/actions/workflows/ci.yml)

## Install

You need Node.js 22.22.2 or later in the 22 series, and Linux or macOS. The steps below assume a checkout at `~/foxhole-ctx`. For any other location, set `FOXHOLE_CTX_ROOT` as described under [AGY](#agy).

**1. Build and test**

```bash
git clone https://github.com/brighteyekid/foxhole-ctx.git ~/foxhole-ctx
cd ~/foxhole-ctx
npm ci && npm run build && npm test
```

The browser test needs Chromium and is skipped without it. To include it, run `npx playwright-core install chromium` first.

**2. Put `ctx` on your PATH and start the daemon**

```bash
mkdir -p ~/.local/bin
ln -sf "$PWD/cli/dist/cli.js" ~/.local/bin/ctx
ctx daemon start
```

**3. Verify**

```bash
ctx doctor      # database, search indexes, daemon, and integrations
ctx dashboard   # prints a one-time link to the dashboard
```

### Run the daemon at login (Linux)

```bash
mkdir -p ~/.config/systemd/user
sed "s|%h/foxhole-ctx|$PWD|g" scripts/foxhole-ctx.service > ~/.config/systemd/user/foxhole-ctx.service
systemctl --user daemon-reload
systemctl --user enable --now foxhole-ctx.service
```

The unit finds `node` in `~/.local/bin`, `/usr/local/bin`, `/usr/bin`, or `/bin`. If you use a version manager, add its directory to the `PATH` line.

## Connect your tools

### Any MCP client

```json
{
  "mcpServers": {
    "foxhole-ctx": { "command": "ctx", "args": ["serve"] }
  }
}
```

`ctx serve` offers seven tools: `ctx_brief`, `ctx_search`, `ctx_write`, `ctx_handoff`, `ctx_session`, `ctx_context`, and `ctx_feedback`. A useful rule for agents:

> Call `ctx_brief` with the project namespace at session start, and `ctx_handoff` before ending a session.

### Brave extension

1. Open `brave://extensions` and turn on **Developer mode**.
2. Click **Load unpacked** and select `apps/brave-extension/dist`.
3. Run `ctx pair` and enter the code in the extension popup within two minutes.
4. Open a ChatGPT, Claude, or Gemini conversation and click **Capture Conversation**.

Reload the extension after every rebuild. Clicking **Unpair** revokes its token. To revoke every paired extension, delete `~/.foxhole-ctx/clients.json`.

### OpenCode

```bash
node scripts/wire-opencode.mjs
```

This adds the plugin to `~/.config/opencode/opencode.json`. Add the MCP server above to the same file.

### AGY

```bash
mkdir -p ~/.gemini/config/plugins
ln -s "$PWD/integrations/agy" ~/.gemini/config/plugins/foxhole-ctx
agy plugin validate --strict integrations/agy
```

The plugin looks for the checkout in `$FOXHOLE_CTX_ROOT`, then in `~/foxhole-ctx`.

## Backup and restore

```bash
ctx backup                 # writes to ~/.foxhole-ctx/backups/
ctx backup ~/snapshot.db   # never overwrites an existing file
ctx restore ~/snapshot.db
```

Restore checks the file first, saves the current data as `backups/pre-restore-*.db`, and then replaces everything in one transaction. The daemon can stay running, and a failed restore changes nothing.

## Configuration

| Variable | Default | Purpose |
| :--- | :--- | :--- |
| `FOXHOLE_CTX_HOME` | `~/.foxhole-ctx` | Data directory |
| `FOXHOLE_CTX_DB` | `$FOXHOLE_CTX_HOME/context.db` | Database file. When set to another file, the CLI and MCP server skip the daemon. |
| `FOXHOLE_CTX_PORT` | `4777` | Daemon port. The extension supports only the default. |
| `FOXHOLE_CTX_ROOT` | `~/foxhole-ctx` | Checkout used by the AGY plugin |

## Security model

- **Network:** the daemon binds to `127.0.0.1` only. It rejects unknown `Host` headers, which blocks DNS rebinding, and unknown `Origin` headers.
- **Access:** every data route needs a bearer token. Pairing and dashboard codes work once and expire after two minutes. An extension token can capture conversations and read context packs, but it cannot list transcripts, change settings, or pin memories.
- **Files:** the data directory is `0700`. Tokens, the database, and backups are `0600`.
- **Secrets:** known credential formats are redacted before anything is stored or indexed. This is pattern matching, so an unusual secret can get through. Data saved by older versions is not redacted again.
- **Agents:** only you can pin a memory or bring an archived one back. Captured web content is stored as notes and labelled that way in every context pack, but an agent can still be influenced by what it reads.
- **Not covered:** programs running as your own user can read the token and the database.

## Development

npm workspaces, TypeScript in strict mode. `npm run typecheck` checks types, and `npm run check:repo` looks for personal paths, credentials, and database files. CI runs both, along with the build and every test.

| Path | Contents |
| :--- | :--- |
| `packages/core` | Schemas, redaction, configuration |
| `packages/storage` | SQLite (WAL and FTS5), migrations, backup and restore |
| `packages/retrieval` | Ranking and context packs |
| `packages/adapters` | OpenCode and AGY adapters |
| `apps/daemon`, `apps/dashboard` | HTTP service and its web UI |
| `apps/brave-extension` | Manifest V3 extension |
| `integrations` | MCP server and plugin packages |
| `cli` | The `ctx` command |

## License

[MIT](LICENSE)
