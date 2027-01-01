# Changelog

## 2.1.0

Security release. Update if you use 2.0.0.

### Security

- Any local program could request the daemon's access token from `/v1/dashboard/token`. That route is gone. `ctx dashboard` now prints a one-time sign-in link.
- Extension tokens work only for the extension that paired, and unpairing revokes them.
- Pairing codes expire after two minutes. Failed logins are limited.
- The daemon refuses to listen on anything but `127.0.0.1`, and rejects unknown hosts and origins.
- The database and its backups are readable only by their owner.
- More secret formats are removed before saving, including database URLs, AWS session keys, and truncated private keys.
- MCP errors no longer contain file paths or secrets, and responses have a size limit.

### Fixed

- Deleting expired data failed when two conversations shared a memory.
- `ctx doctor` did not notice a damaged search index.
- Opening a new database from several processes at once could fail with "database is locked".
- Searches failed on some special characters, and found nothing in Chinese or Japanese text.
- A failed restore could leave the database damaged. Restore now happens in one step, and the daemon can stay running.
- A write that the daemon did not confirm could be saved twice.
- Long conversations were too large for one request. The extension now sends them in parts.
- Two folders with the same name shared one project.

### Changed

- New design for the extension and the dashboard, with light and dark themes.
- The repository uses npm workspaces instead of pnpm.
- Paths are no longer tied to one machine. `FOXHOLE_CTX_ROOT` tells the AGY plugin where the code is.
- Added `ctx dashboard` and `ctx version`.

## 2.0.0

First public version: daemon, dashboard, browser extension, MCP server, and plugins for OpenCode and AGY.
