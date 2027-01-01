---
name: shared-memory
description: Use Engram shared memory tools to load project context, search tenant memories, and persist durable lessons across agents.
---

# Shared Memory (Engram)

## When to call
1. `memory_get_brief` at task start (pass `task_hint` and active file `paths` when known). Expand indexed ids with `memory_get`; if `omitted_lessons_count > 0`, call `memory_search` (supports `tags`, `paths`, `memory_type`, `updated_after`, `updated_before`, `include_superseded`). Brief/search/get include provenance, supersedes markers, `code_refs`, and untrusted fences for `origin=external_unverified`.
2. `memory_upsert_context` for durable decisions, status, and session handoffs — key `handoff/latest` for handoffs (never as a lesson). Set optional `code_refs` (`[{ path, symbol? }]`) on code-grounded decisions/incidents so PR drift checks catch stale memories, plus optional `origin` (`agent`|`user_stated`|`external_unverified`), `memory_type` (`fact`|`decision`|`preference`|`incident`|`handoff`|`note`) and `ttl_seconds`/`expires_at` for temporary context.
3. `memory_save_lesson` for team knowledge (`scope: "workspace"`, default) or personal prefs (`scope: "user"`). Check `similar_memories` in the response and pass `supersedes_id` when replacing an outdated lesson. Optional `code_refs` links the lesson to repository files; optional `origin` defaults to `agent`.
4. `project_list` / `project_upsert` before writing context on a new slug.

## Boundaries
- Any decision, handoff, or lesson useful across agents/sessions goes in Engram, never in local auto-memory. Disable Claude Code auto-memory on Engram-managed repos with `autoMemoryEnabled: false`.
- Never store secrets, API keys, tokens, or credentials in Engram (writes are scanned and blocked or redacted by workspace policy).
