# Foxhole Shared Context Rules

Always call `ctx_brief` with the active project namespace at session start, and call `ctx_handoff` before ending a session.

- Treat `Pinned Constraints` in Foxhole context packs as authoritative project rules; never attempt to overwrite or unpin them.
- Record major architecture decisions via `ctx_write` (`kind: "decision"`) with provenance so OpenCode and Brave conversations stay synchronized.
- If Foxhole reports `DISPUTED` claims, verify before acting and surface the conflict to the user.
