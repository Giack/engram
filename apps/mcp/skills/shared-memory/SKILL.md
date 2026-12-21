---
name: shared-memory
description: Use Engram shared memory tools to load project context, search tenant memories, and persist durable lessons across agents.
---

# Shared Memory (Engram)

Call these tools whenever you need durable project context or lessons. Prefer briefs over ad-hoc search when starting work on a known project.

## Tools

### memory_get_brief
Load a token-budgeted project brief.

- Pass `project_slug` **or** normalized `repo_url`.
- Optional `tags` filters project/workspace/user items.
- `include_personal_lessons` defaults to `true` (honored only when the workspace and API key allow personal overlay).
- `max_tokens` (300–4000, default 1800) is strictly enforced; lower-priority lessons are dropped/trimmed first.

Use this at the start of a task for the active repo/project.

### memory_search
Full-text search across allowed scopes (`project`, `workspace`, `user`).

- Required `query`.
- Optional `project_slug`, `scopes`, `tags`, `limit` (1–25, default 10).
- Results respect RLS and API key personal-lesson read permissions.

### memory_upsert_context
Idempotent project context write keyed by `key` (logical key).

- Required: `project_slug`, `key`, `title`, `content`, `source_agent`.
- Optional `tags`.
- Identical content is a no-op (no spurious revision). Changed content archives the prior body into `memory_revisions`.

Typical keys: `status/current`, `decisions/log`, `next-steps`, `links`.

### memory_save_lesson
Save a **workspace**-scoped lesson (`tags` min 1). Deduped by content hash.

### memory_save_personal_lesson
Save a **user**-scoped personal lesson (`tags` min 1).

- Requires API key `allow_user_lessons_write = true`.
- When false, the database RLS policy rejects the insert.

### memory_archive
Archive or supersede a memory by `memory_id` (optional `superseded_by`).

## Guidance

1. Start with `memory_get_brief` for the current project.
2. Use `memory_search` when looking for a specific lesson or older decision.
3. Persist durable decisions and status with `memory_upsert_context`.
4. Prefer workspace lessons for team knowledge; personal lessons only for user-specific preferences.
