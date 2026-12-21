import { createHash } from "node:crypto";

/** SHA-256 hex digest of a UTF-8 string (API keys and content hashes). */
export function sha256Hex(input: string): string {
  return createHash("sha256").update(input, "utf8").digest("hex");
}

/** Content hash for memory dedup / idempotency. */
export function contentHash(title: string, content: string): string {
  return sha256Hex(`${title}\n${content}`);
}

/** Normalize repo URLs for lookup (lowercase, strip trailing slash / .git). */
export function normalizeRepoUrl(url: string): string {
  let u = url.trim().toLowerCase();
  u = u.replace(/\.git$/, "");
  u = u.replace(/\/$/, "");
  return u;
}

/** Rough token estimate (~4 chars/token) for brief budgeting. */
export function estimateTokens(text: string): number {
  if (!text) return 0;
  return Math.max(1, Math.ceil(text.length / 4));
}
