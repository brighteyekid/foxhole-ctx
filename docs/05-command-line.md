---
title: Command line
description: Every ctx command.
---

Run `ctx help` for a summary.

## Service

| Command | What it does |
| :--- | :--- |
| `ctx daemon start` | Start the daemon in the background |
| `ctx daemon status` | Show its state as JSON |
| `ctx daemon stop` | Stop it |
| `ctx doctor` | Check the database, indexes, daemon, and integrations |
| `ctx dashboard` | Print a one-time link to the dashboard |
| `ctx pair` | Print a one-time code for the extension |
| `ctx serve` | Run the MCP server. Your MCP client does this for you |

## Memories

```bash
ctx write my-app decision "Use SQLite for local data" --tags storage
ctx write my-app constraint "Never log tokens" --pin
ctx list my-app --limit 20
ctx search "sqlite" --namespace my-app
ctx memory pin <memory-id>
ctx memory unpin <memory-id>
ctx memory archive <memory-id>
ctx memory resolve <old-id> --superseded-by <new-id>
```

Two active memories conflict when they have the same key and different content. Both are then marked as disputed until you resolve them.

## Context

```bash
ctx brief my-app                       # the summary agents see
ctx pack my-app --query "billing"      # the same, matched to a topic and ready to paste
ctx handoff my-app --summary "Webhook done" --next "Add alerts"
```

## Conversations

```bash
ctx capture import chat.json --source chatgpt --namespace my-app
ctx capture export <session-id> --format markdown
pbpaste | ctx ingest my-app --source gemini
```

`capture import` accepts plain text, or JSON with a `messages` list of `role` and `content`. `ctx ingest` reads text from standard input, so any command can feed it.

## Projects

```bash
ctx project list
ctx project create "My app" --namespace my-app --root ~/code/my-app
```

## Backup and restore

```bash
ctx backup                   # saved in ~/.foxhole-ctx/backups/
ctx backup ~/snapshot.db     # never overwrites a file
ctx restore ~/snapshot.db
```

Restore checks the file first and saves your current data as `backups/pre-restore-*.db`. It then replaces everything in one step, so a failed restore changes nothing. The daemon can stay running.
