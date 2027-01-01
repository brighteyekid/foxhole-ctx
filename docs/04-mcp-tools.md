---
title: MCP tools
description: The seven tools that agents can call, with their inputs and limits.
---

`ctx serve` runs an MCP server over standard input and output. It uses the daemon when it is running, and opens the database directly when it is not.

| Tool | What it does |
| :--- | :--- |
| `ctx_brief` | Returns a short summary of a project |
| `ctx_context` | Returns a summary matched to a task or question |
| `ctx_search` | Searches memories and conversations |
| `ctx_write` | Saves a memory |
| `ctx_handoff` | Saves where the work stopped and what comes next |
| `ctx_session` | Saves messages or agent events |
| `ctx_feedback` | Confirms, rejects, replaces, or archives a memory |

## Inputs

| Tool | Required | Optional |
| :--- | :--- | :--- |
| `ctx_brief` | `namespace` | `max_chars` (500 to 32,000; default 6,000) |
| `ctx_context` | `namespace` | `query`, `max_chars` (default 8,000) |
| `ctx_search` | `query` | `namespace`, `kind`, `source_app`, `limit` (1 to 8) |
| `ctx_write` | `namespace`, `kind`, `content`, `source` | `tags`, `source_app`, `normalized_key`, `provenance` |
| `ctx_handoff` | `namespace`, `summary`, `next_steps`, `source` | `open_files`, `blockers`, `session_id`, `idempotency_key` |
| `ctx_session` | `source_app` | `namespace`, `source_session_id`, `title`, `url`, `messages`, `events`, `idempotency_key` |
| `ctx_feedback` | `memory_id`, `action` | `reason`, `superseded_by`, `actor` |

A namespace is a project's short name, such as `my-app`. Memories in `global` apply to every project.

`kind` is one of `fact`, `decision`, `constraint`, `task`, `status`, `preference`, `handoff`, or `open_question`.

## Limits

- Unknown arguments are rejected.
- A memory holds up to 2,000 characters, and a handoff summary up to 1,500.
- One response is never longer than 40,000 characters. Search results stop at 24,000 and then include `"truncated": true`.

## What agents can't do

An agent can't pin a memory, change a pinned one, or bring back one you archived. Only you can, in the dashboard or with `ctx`.

## Errors

Failed calls return a code and a message, without file paths or secrets:

```json
{ "error": { "code": "NOT_FOUND", "message": "Memory not found: mem_123" } }
```
