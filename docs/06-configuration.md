---
title: Configuration
description: Environment variables, running at login, and updating.
---

## Environment variables

| Variable | Default | Purpose |
| :--- | :--- | :--- |
| `FOXHOLE_CTX_HOME` | `~/.foxhole-ctx` | Where data is kept |
| `FOXHOLE_CTX_DB` | `$FOXHOLE_CTX_HOME/context.db` | The database file. If you choose another file, `ctx` and the MCP server open it directly instead of using the daemon |
| `FOXHOLE_CTX_PORT` | `4777` | The daemon's port. The extension only supports the default |
| `FOXHOLE_CTX_ROOT` | `~/foxhole-ctx` | Where the AGY plugin looks for the code |

The daemon only listens on `127.0.0.1`. It refuses to start on any other address.

## Run at login

On Linux with systemd, from your checkout:

```bash
mkdir -p ~/.config/systemd/user
sed "s|%h/foxhole-ctx|$PWD|g" scripts/foxhole-ctx.service > ~/.config/systemd/user/foxhole-ctx.service
systemctl --user daemon-reload
systemctl --user enable --now foxhole-ctx.service
```

The service looks for `node` in `~/.local/bin`, `/usr/local/bin`, `/usr/bin`, and `/bin`. If you use a version manager, add its folder to the `PATH` line in the file.

## How long data is kept

Everything is kept until you set a limit under **Settings** in the dashboard. You can set one limit for all projects and a different one for a single project. Limits apply when you select **Delete expired data now**. Expired conversations are deleted. Expired memories are archived, and pinned memories are never touched.

## Update

```bash
cd ~/foxhole-ctx
git pull
npm ci && npm run build
```

Then restart the daemon and reload the extension. The database is upgraded on the next start, after a backup.

## Uninstall

Stop the daemon, remove the extension, and delete the checkout. Your data stays in `~/.foxhole-ctx` until you delete that folder.
