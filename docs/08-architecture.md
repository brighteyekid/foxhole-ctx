---
title: Architecture
description: How the parts fit together, and where to find them in the code.
---

```text
ChatGPT, Claude, Gemini ── extension ──┐
OpenCode, AGY ──────────── plugins ────┤
ctx, dashboard ────────────────────────┼── daemon ── SQLite
MCP clients ─────── ctx serve ─────────┘   127.0.0.1:4777
```

The daemon is the usual way in. `ctx` and `ctx serve` can also open the database themselves when the daemon is off. Several processes can write safely: SQLite runs in WAL mode, and each write takes its lock first.

## What is stored

| Table | Contents |
| :--- | :--- |
| `projects` | A name, a namespace, and optionally a folder |
| `sessions`, `messages` | Saved conversations |
| `memories`, `memory_sources` | Short statements, and where each came from |
| `agent_events` | Tool runs, edits, and errors |
| `handoffs` | Where a session stopped and what comes next |
| `audit_logs` | Who pinned, archived, or resolved what |
| `retention_settings` | How long to keep data |

Messages, memories, events, and handoffs each have a full-text index (FTS5), kept up to date by triggers. `ctx doctor` compares all four with their tables.

## How context is chosen

A context pack is built in a fixed order until it reaches its size limit:

1. Pinned constraints, global first
2. Status and preferences
3. Tasks and open questions
4. Recent decisions
5. Handoffs
6. Disputed memories
7. Other relevant memories
8. Recent agent activity

Within step 7, memories are ranked by project, kind, age, number of sources, confidence, and search match. No model is involved, so the same data gives the same result.

## Code

| Path | Contents |
| :--- | :--- |
| `packages/core` | Schemas, redaction, and configuration |
| `packages/storage` | Database, migrations, backup, and restore |
| `packages/retrieval` | Ranking and context packs |
| `packages/adapters` | OpenCode and AGY adapters |
| `apps/daemon` | HTTP service |
| `apps/dashboard` | Dashboard, served by the daemon |
| `apps/brave-extension` | Browser extension |
| `integrations` | MCP server and plugin packages |
| `cli` | The `ctx` command |
| `website` | This website |
