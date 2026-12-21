---
name: shared-memory
description: Use Engram shared memory tools to load project context, search tenant memories, and persist durable lessons across agents.
---

# Shared Memory (Engram)

## When to call
1. `memory_get_brief` at task start (pass `task_hint` when known). Expand indexed ids with `memory_get`; if `omitted_lessons_count > 0`, call `memory_search`.
2. `memory_upsert_context` for durable decisions, status, and session handoffs — key `handoff/latest` for handoffs (never as a lesson).
3. `memory_save_lesson` for team knowledge (`scope: "workspace"`, default) or personal prefs (`scope: "user"`).
4. `project_list` / `project_upsert` before writing context on a new slug.

## Boundaries
- Any decision, handoff, or lesson useful across agents/sessions goes in Engram, never in local auto-memory. Disable Claude Code auto-memory on Engram-managed repos with `autoMemoryEnabled: false`.
- Never store secrets, API keys, tokens, or credentials in Engram.
