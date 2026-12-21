import { createHash } from "node:crypto";

/** SHA-256 hex digest of a UTF-8 string (API keys and content hashes). */
export function sha256Hex(input: string): string {
  return createHash("sha256").update(input, "utf8").digest("hex");
}

/** Content hash for memory dedup / idempotency. */
export function contentHash(title: string, content: string): string {
  return sha256Hex(`${title}\n${content}`);
}

/**
 * Canonical repo URL for storage + lookup.
 * Produces `github.com/owner/repo` (lowercase, no `.git`, no trailing slash)
 * from either `https://…` or `git@host:path` forms.
 */
export function normalizeRepoUrl(url: string): string {
  let u = url.trim().toLowerCase();

  const ssh = /^git@([^:]+):(.+)$/.exec(u);
  if (ssh) {
    u = `${ssh[1]}/${ssh[2]}`;
  } else {
    u = u.replace(/^https?:\/\//, "");
  }

  u = u.replace(/\.git$/, "");
  u = u.replace(/\/$/, "");
  return u;
}

/**
 * SQL expression that mirrors {@link normalizeRepoUrl} for a text column.
 * Used so memory_get_brief lookup matches stored canonical (and legacy) values.
 */
export function normalizeRepoUrlSql(column: string): string {
  // Mirror normalizeRepoUrl: git@host:path | strip https?://, strip .git, strip trailing /
  return `lower(regexp_replace(regexp_replace(regexp_replace(regexp_replace(${column}, '^git@([^:]+):', '\\1/', 'i'), '^https?://', '', 'i'), '\\.git$', '', 'i'), '/$', ''))`;
}

/** Rough token estimate (~4 chars/token) for brief budgeting. */
export function estimateTokens(text: string): number {
  if (!text) return 0;
  return Math.max(1, Math.ceil(text.length / 4));
}
