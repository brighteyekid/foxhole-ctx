---
name: foxhole-ctx
description: Retrieve, search, write, and hand off shared local context across AGY, OpenCode, and Brave Browser via Foxhole Context Daemon.
---

# Foxhole Shared Context (`foxhole-ctx`)

Use the `foxhole-ctx` MCP tools to coordinate context across tools:

- `ctx_brief`: Fetch bounded project context (`global` + project pinned constraints, tasks, decisions, handoffs).
- `ctx_context`: Fetch task-specific context tailored to a query.
- `ctx_search`: Full-text BM25 search across curated memories and captured transcripts.
- `ctx_write`: Persist new `fact`, `decision`, `constraint`, `task`, `status`, `preference`, `handoff`, or `open_question` memories.
- `ctx_handoff`: Persist a structured session handoff (`summary`, `next_steps`, `open_files`, `blockers`).
- `ctx_session`: Record or incrementally update a session transcript/event stream.
- `ctx_feedback`: Confirm, reject, supersede, or archive unpinned candidate memories.
