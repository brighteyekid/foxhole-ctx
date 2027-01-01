---
title: Getting started
description: Install foxhole-ctx, start the daemon, and save your first memory.
---

foxhole-ctx runs on your own computer. A small background service, the daemon, keeps everything in one SQLite database. Your browser, coding agents, and terminal all read from and write to it.

You need Linux or macOS, and Node.js 22.22.2 or a later 22 release.

## Install

```bash
git clone https://github.com/brighteyekid/foxhole-ctx.git ~/foxhole-ctx
cd ~/foxhole-ctx
npm ci && npm run build
```

Put the `ctx` command on your PATH:

```bash
mkdir -p ~/.local/bin
ln -sf ~/foxhole-ctx/cli/dist/cli.js ~/.local/bin/ctx
```

If your shell can't find `ctx` afterwards, add `~/.local/bin` to your PATH.

## Start the daemon

```bash
ctx daemon start
ctx doctor
```

`ctx doctor` checks the database, the search indexes, the daemon, and your integrations. It prints `"ok": true` when the database is healthy.

To start the daemon when you log in, see [Run at login](./06-configuration.md#run-at-login).

## Save something

```bash
ctx project create "My app" --namespace my-app
ctx write my-app constraint "Every API route checks the tenant first." --pin
ctx brief my-app
```

`ctx brief` prints what an agent sees at the start of a session. Pinned constraints always come first.

## Connect your tools

- [Browser extension](./02-browser-extension.md): save ChatGPT, Claude, and Gemini conversations.
- [Coding agents](./03-coding-agents.md): OpenCode, AGY, and any MCP client.

## Open the dashboard

```bash
ctx dashboard
```

This prints a link that signs you in once. Use the dashboard to read saved conversations, pin memories, settle conflicts, and choose how long to keep data.
