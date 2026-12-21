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
- Optional `tags` participate in the lesson relevance gate (unioned with the project's `default_tags`).
- Optional `task_hint` (1–500 chars) ranks workspace/user lessons via FTS (or hybrid RRF when embeddings are enabled).
- `include_personal_lessons` defaults to `true` (honored only when the workspace and API key allow personal overlay).
- `max_tokens` (300–4000, default 1800) is strictly enforced with scope quotas:
  - project context: ~65% (never displaced by lessons; unused lesson budget returns to project)
  - workspace lessons: max **5** items / ~20% tokens
  - user lessons: max **3** items / ~15% tokens
- Lessons enter the brief only when **pinned**, tag-overlapping, or matching `task_hint`. If nothing matches, **0 lessons** are returned (never padded).
- Response includes `omitted_lessons_count`: when > 0, call `memory_search` for deeper lookup.

Use this at the start of a task for the active repo/project. Pass `task_hint` with a short description of the current work.

### memory_search
Hybrid search across allowed scopes (`project`, `workspace`, `user`).

- Required `query`.
- Optional `project_slug`, `scopes`, `tags`, `limit` (1–25, default 10).
- Combines `tsvector` rank with optional `halfvec` cosine distance via Reciprocal Rank Fusion when the workspace `embeddings_mode !== 'none'` and an embedder is configured; otherwise FTS-only.
- Results respect RLS and API key personal-lesson read permissions.

### memory_upsert_context
Idempotent project context write keyed by `key` (logical key).

- Required: `project_slug`, `key`, `title`, `content`, `source_agent`.
- Optional `tags`.
- Identical content is a no-op (no spurious revision). Changed content archives the prior body into `memory_revisions`.

Typical keys: `status/current`, `decisions/log`, `next-steps`, `links`, **`handoff/latest`**.

**Session handoffs belong here** under `handoff/latest` — do **not** save handoffs as workspace lessons.

### memory_save_lesson
Save a **workspace**-scoped lesson (`tags` min 1). Deduped by content hash.

- Optional `pinned` (default `false`). Pinned lessons are always eligible for briefs regardless of tags/`task_hint`.

### memory_save_personal_lesson
Save a **user**-scoped personal lesson (`tags` min 1).

- Optional `pinned` (default `false`).
- Requires API key `allow_user_lessons_write = true`.
- When false, the database RLS policy rejects the insert.

### memory_archive
Archive or supersede a memory by `memory_id` (optional `superseded_by`).

### project_list
Discover existing project slugs in the workspace (ordered by slug). Soft-archived projects are omitted unless `include_archived: true`. Honors `allowed_project_ids` for project-scoped keys.

### project_upsert
Create or update a project by `slug` before calling `memory_upsert_context` on a new project, or to set `repo_url` / `default_tags`.

- Required: `slug`, `name`.
- Optional: `repo_url` (omitted keeps existing; `null` clears), `default_tags` (omitted keeps existing; `[]` clears; max 10, same tag tokens as memories).
- `repo_url` is stored/looked up in canonical form (`github.com/owner/repo`).
- Requires write permission. Project-scoped keys cannot create projects or modify projects outside their allowlist.

## Guidance

1. Use `project_list` when you need existing slugs; `project_upsert` to ensure a project exists (or update `default_tags`) before writing context.
2. Start with `memory_get_brief` for the current project (include `task_hint` when you know the task).
3. If `omitted_lessons_count > 0`, call `memory_search` for targeted lookup.
4. Persist durable decisions, status, and **session handoffs** with `memory_upsert_context` (`handoff/latest` for handoffs).
5. Prefer workspace lessons for team knowledge; personal lessons only for user-specific preferences.
6. Pin only high-priority lessons that should always appear in briefs.
