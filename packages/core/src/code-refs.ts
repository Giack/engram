import type { MemoryScope, MemoryType } from "./types.js";

/** Link from a memory to a repository file path, directory prefix, or glob. */
export interface CodeRef {
  path: string;
  repo?: string;
  symbol?: string;
  git_sha?: string;
}

export type GitChangeStatus = "added" | "modified" | "deleted" | "renamed";

export interface ChangedCodeFile {
  path: string;
  status: GitChangeStatus;
  previous_path?: string;
}

export type DriftSeverity = "high" | "medium";

export interface DriftMatchedRef {
  ref_path: string;
  symbol?: string;
  changed_path: string;
  change_status: GitChangeStatus;
}

export interface DriftedMemory {
  memory_id: string;
  scope: MemoryScope;
  project_slug: string | null;
  logical_key: string | null;
  title: string;
  memory_type: MemoryType | null;
  source_agent: string;
  updated_at: string;
  verified_at: string | null;
  severity: DriftSeverity;
  matched_refs: DriftMatchedRef[];
  reason: string;
}

export interface DriftReport {
  checked_files: number;
  checked_memories: number;
  high_count: number;
  medium_count: number;
  drifted_memories: DriftedMemory[];
}

export interface DriftCandidateMemory {
  id: string;
  scope: MemoryScope;
  project_slug: string | null;
  logical_key: string | null;
  title: string;
  memory_type: MemoryType | null;
  source_agent: string;
  updated_at: Date;
  verified_at: Date | null;
  code_refs: CodeRef[];
}

export const DRIFT_COMMENT_MARKER = "<!-- engram-drift-report -->";
export const MAX_CODE_REFS = 20;

/**
 * Normalize a repository-relative code path or glob pattern.
 * Rejects path traversal segments (`..`) and empty strings.
 */
export function normalizeCodePath(raw: string): string {
  const normalized = raw
    .trim()
    .replace(/\\/g, "/")
    .replace(/^(?:\.\/)+/, "")
    .replace(/^\/+/, "")
    .replace(/\/{2,}/g, "/")
    .replace(/\/+$/, "");

  if (!normalized) {
    throw new Error("Code path must not be empty");
  }

  const segments = normalized.split("/");
  if (segments.some((s) => s === "..")) {
    throw new Error(`Code path must not contain traversal segments ('..'): ${raw}`);
  }

  return normalized;
}

/** Dedupe and normalize CodeRef objects (preserving first-seen order). */
export function normalizeCodeRefs(refs: readonly CodeRef[]): CodeRef[] {
  const seen = new Set<string>();
  const out: CodeRef[] = [];
  for (const r of refs) {
    const path = normalizeCodePath(r.path);
    const key = `${path}::${r.repo ?? ""}::${r.symbol ?? ""}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const entry: CodeRef = { path };
    if (r.repo) entry.repo = r.repo.trim();
    if (r.symbol) entry.symbol = r.symbol.trim();
    if (r.git_sha) entry.git_sha = r.git_sha.trim().toLowerCase();
    out.push(entry);
    if (out.length >= MAX_CODE_REFS) break;
  }
  return out;
}

/** Parse raw DB jsonb `code_refs` defensively into typed `CodeRef[]`. */
export function parseCodeRefsRow(raw: unknown): CodeRef[] {
  if (!Array.isArray(raw)) return [];
  const out: CodeRef[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const obj = item as Record<string, unknown>;
    if (typeof obj.path !== "string" || !obj.path.trim()) continue;
    try {
      const ref: CodeRef = { path: normalizeCodePath(obj.path) };
      if (typeof obj.repo === "string" && obj.repo.trim()) {
        ref.repo = obj.repo.trim();
      }
      if (typeof obj.symbol === "string" && obj.symbol.trim()) {
        ref.symbol = obj.symbol.trim();
      }
      if (typeof obj.git_sha === "string" && obj.git_sha.trim()) {
        ref.git_sha = obj.git_sha.trim();
      }
      out.push(ref);
    } catch {
      // Skip malformed legacy rows
    }
  }
  return out;
}

/** Extract deduped normalized path strings for Postgres `code_paths text[]` indexing. */
export function extractCodePaths(refs: readonly CodeRef[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const ref of refs) {
    try {
      const p = normalizeCodePath(ref.path);
      if (seen.has(p)) continue;
      seen.add(p);
      out.push(p);
      if (out.length >= MAX_CODE_REFS) break;
    } catch {
      // Skip invalid entries
    }
  }
  return out;
}

/** Canonical comparison key for checking whether two `code_refs` lists differ. */
export function codeRefsEqual(a: readonly CodeRef[], b: readonly CodeRef[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    const x = a[i]!;
    const y = b[i]!;
    if (
      x.path !== y.path ||
      (x.repo ?? "") !== (y.repo ?? "") ||
      (x.symbol ?? "") !== (y.symbol ?? "") ||
      (x.git_sha ?? "") !== (y.git_sha ?? "")
    ) {
      return false;
    }
  }
  return true;
}

function hasGlobChars(pattern: string): boolean {
  return pattern.includes("*") || pattern.includes("?");
}

function globToRegExp(pattern: string): RegExp {
  let regex = "^";
  for (let i = 0; i < pattern.length; i += 1) {
    const ch = pattern[i]!;
    if (ch === "*") {
      if (pattern[i + 1] === "*") {
        if (pattern[i + 2] === "/") {
          regex += "(?:.*/)?";
          i += 2;
        } else {
          regex += ".*";
          i += 1;
        }
      } else {
        regex += "[^/]*";
      }
    } else if (ch === "?") {
      regex += "[^/]";
    } else if (/[.+^${}()|[\]\\]/.test(ch)) {
      regex += `\\${ch}`;
    } else {
      regex += ch;
    }
  }
  regex += "$";
  return new RegExp(regex);
}

/**
 * Check whether a stored `refPath` (exact path, directory prefix, or glob)
 * matches a repository `targetPath`.
 */
export function codePathMatchesFile(refPath: string, targetPath: string): boolean {
  let normRef: string;
  let normTarget: string;
  try {
    normRef = normalizeCodePath(refPath);
    normTarget = normalizeCodePath(targetPath);
  } catch {
    return false;
  }

  if (normRef === normTarget) return true;

  if (hasGlobChars(normRef)) {
    return globToRegExp(normRef).test(normTarget);
  }

  // Directory prefix match when refPath is a folder (no glob).
  return normTarget.startsWith(`${normRef}/`);
}

/**
 * Check whether any code ref on a memory matches any query path (or vice versa
 * when callers pass a glob in `paths`).
 */
export function memoryMatchesAnyPath(
  codeRefs: readonly CodeRef[],
  paths: readonly string[],
): boolean {
  if (codeRefs.length === 0 || paths.length === 0) return false;
  for (const ref of codeRefs) {
    for (const target of paths) {
      if (
        codePathMatchesFile(ref.path, target) ||
        codePathMatchesFile(target, ref.path)
      ) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Parse output of `git diff --name-status`.
 * Supports `A`, `M`, `D`, `Rxxx old new`, `Cxxx old new`, `T`, etc.
 */
export function parseGitNameStatus(output: string): ChangedCodeFile[] {
  const results: ChangedCodeFile[] = [];
  for (const rawLine of output.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const parts = line.split("\t");
    if (parts.length < 2) continue;

    const code = parts[0]!.trim().toUpperCase();
    const firstPath = parts[1]!.trim();
    const secondPath = parts[2]?.trim();

    try {
      if (code.startsWith("R") && secondPath) {
        results.push({
          status: "renamed",
          previous_path: normalizeCodePath(firstPath),
          path: normalizeCodePath(secondPath),
        });
      } else if (code.startsWith("C") && secondPath) {
        results.push({
          status: "added",
          path: normalizeCodePath(secondPath),
        });
      } else if (code.startsWith("D")) {
        results.push({
          status: "deleted",
          path: normalizeCodePath(firstPath),
        });
      } else if (code.startsWith("A")) {
        results.push({
          status: "added",
          path: normalizeCodePath(firstPath),
        });
      } else {
        results.push({
          status: "modified",
          path: normalizeCodePath(firstPath),
        });
      }
    } catch {
      // Skip paths outside repo / invalid segments
    }
  }
  return results;
}

function buildDriftReason(matches: readonly DriftMatchedRef[]): string {
  const deleted = matches.filter((m) => m.change_status === "deleted");
  if (deleted.length > 0) {
    return `Referenced file deleted: ${deleted[0]!.changed_path}`;
  }
  const renamed = matches.filter((m) => m.change_status === "renamed");
  if (renamed.length > 0) {
    return `Referenced file renamed from ${renamed[0]!.changed_path}`;
  }
  const uniquePaths = Array.from(new Set(matches.map((m) => m.changed_path)));
  if (uniquePaths.length === 1) {
    return `Referenced file modified: ${uniquePaths[0]}`;
  }
  return `${uniquePaths.length} referenced files modified: ${uniquePaths.slice(0, 3).join(", ")}`;
}

/**
 * Evaluate which active code-grounded memories are potentially stale given a
 * list of changed repository files.
 */
export function evaluateCodeDrift(
  changedFiles: readonly ChangedCodeFile[],
  memories: readonly DriftCandidateMemory[],
): DriftReport {
  const drifted: DriftedMemory[] = [];

  for (const mem of memories) {
    if (!mem.code_refs || mem.code_refs.length === 0) continue;

    const matchKeySet = new Set<string>();
    const matches: DriftMatchedRef[] = [];

    for (const ref of mem.code_refs) {
      for (const file of changedFiles) {
        const candidatePaths: string[] = [file.path];
        if (file.status === "renamed" && file.previous_path) {
          candidatePaths.push(file.previous_path);
        }

        for (const candidatePath of candidatePaths) {
          if (codePathMatchesFile(ref.path, candidatePath)) {
            const key = `${ref.path}::${candidatePath}::${file.status}`;
            if (!matchKeySet.has(key)) {
              matchKeySet.add(key);
              matches.push({
                ref_path: ref.path,
                ...(ref.symbol ? { symbol: ref.symbol } : {}),
                changed_path: candidatePath,
                change_status: file.status,
              });
            }
          }
        }
      }
    }

    if (matches.length === 0) continue;

    const severity: DriftSeverity = matches.some(
      (m) => m.change_status === "deleted" || m.change_status === "renamed",
    )
      ? "high"
      : "medium";

    drifted.push({
      memory_id: mem.id,
      scope: mem.scope,
      project_slug: mem.project_slug,
      logical_key: mem.logical_key,
      title: mem.title,
      memory_type: mem.memory_type,
      source_agent: mem.source_agent,
      updated_at: mem.updated_at.toISOString(),
      verified_at: mem.verified_at ? mem.verified_at.toISOString() : null,
      severity,
      matched_refs: matches,
      reason: buildDriftReason(matches),
    });
  }

  drifted.sort((a, b) => {
    if (a.severity !== b.severity) {
      return a.severity === "high" ? -1 : 1;
    }
    return b.updated_at.localeCompare(a.updated_at);
  });

  const highCount = drifted.filter((d) => d.severity === "high").length;
  const mediumCount = drifted.filter((d) => d.severity === "medium").length;

  return {
    checked_files: changedFiles.length,
    checked_memories: memories.length,
    high_count: highCount,
    medium_count: mediumCount,
    drifted_memories: drifted,
  };
}

export function formatDriftTerminal(
  report: DriftReport,
  opts: { color?: boolean } = {},
): string {
  const useColor =
    opts.color !== undefined
      ? opts.color
      : Boolean(process.stdout.isTTY) && !process.env["NO_COLOR"];

  const c = {
    bold: (s: string) => (useColor ? `\x1b[1m${s}\x1b[0m` : s),
    dim: (s: string) => (useColor ? `\x1b[2m${s}\x1b[0m` : s),
    green: (s: string) => (useColor ? `\x1b[32m${s}\x1b[0m` : s),
    yellow: (s: string) => (useColor ? `\x1b[33m${s}\x1b[0m` : s),
    red: (s: string) => (useColor ? `\x1b[31m${s}\x1b[0m` : s),
  };

  const lines: string[] = [
    c.bold("Engram Memory Drift Check"),
    c.dim(
      `Checked ${report.checked_files} changed file(s) against ${report.checked_memories} code-grounded memory(ies).`,
    ),
    "",
  ];

  if (report.drifted_memories.length === 0) {
    lines.push(c.green("✓ No potentially stale memories detected."));
    return `${lines.join("\n")}\n`;
  }

  lines.push(
    c.yellow(
      `! ${report.drifted_memories.length} memory(ies) may be affected (high=${report.high_count}, medium=${report.medium_count}):`,
    ),
  );
  lines.push("");

  for (const m of report.drifted_memories) {
    const badge = m.severity === "high" ? c.red("[HIGH]") : c.yellow("[MED]");
    const label = m.logical_key
      ? `${m.project_slug ?? m.scope}/${m.logical_key}`
      : m.scope;
    const typeLabel = m.memory_type ? ` · ${m.memory_type}` : "";
    lines.push(`  ${badge} ${c.bold(m.title)} ${c.dim(`(${label}${typeLabel})`)}`);
    lines.push(`         ${m.reason}`);
    lines.push(
      `         ${c.dim(`id=${m.memory_id} · updated=${m.updated_at.slice(0, 10)}`)}`,
    );
  }
  lines.push("");
  return lines.join("\n");
}

export function formatDriftMarkdown(
  report: DriftReport,
  opts: { dashboardUrl?: string; baseRef?: string; headRef?: string } = {},
): string {
  const lines: string[] = [DRIFT_COMMENT_MARKER];

  const refNote =
    opts.baseRef || opts.headRef
      ? ` (\`${opts.baseRef ?? "base"}...${opts.headRef ?? "HEAD"}\`)`
      : "";

  if (report.drifted_memories.length === 0) {
    lines.push(
      `### ✅ Engram Memory Drift Check${refNote}`,
      "",
      `All **${report.checked_memories}** code-grounded memories look up to date across **${report.checked_files}** changed file(s).`,
      "",
    );
    return lines.join("\n");
  }

  lines.push(
    `### ⚠️ Engram Memory Drift Check${refNote}`,
    "",
    `This change touches code referenced by **${report.drifted_memories.length}** active memory(ies) (**${report.high_count}** high, **${report.medium_count}** medium) across **${report.checked_files}** changed file(s). Please verify or supersede any outdated decisions:`,
    "",
    "| Severity | Memory | Scope / Type | Matched Change | Updated |",
    "| --- | --- | --- | --- | --- |",
  );

  const baseDashboard = opts.dashboardUrl?.replace(/\/+$/, "");

  for (const m of report.drifted_memories) {
    const badge = m.severity === "high" ? "🔴 High" : "🟡 Medium";
    const titleEsc = m.title.replace(/\|/g, "\\|");
    const memoryCell = baseDashboard
      ? `[${titleEsc}](${baseDashboard}/memories?q=${encodeURIComponent(m.title)})`
      : `**${titleEsc}**`;
    const scopeLabel = m.logical_key
      ? `\`${m.project_slug ?? m.scope}/${m.logical_key}\``
      : `\`${m.scope}\``;
    const typeLabel = m.memory_type ? ` (${m.memory_type})` : "";
    const matchSummary = m.matched_refs
      .slice(0, 2)
      .map((r) => `\`${r.changed_path}\` (${r.change_status})`)
      .join("<br/>");
    const extra = m.matched_refs.length > 2 ? ` +${m.matched_refs.length - 2} more` : "";
    lines.push(
      `| ${badge} | ${memoryCell} | ${scopeLabel}${typeLabel} | ${matchSummary}${extra} | ${m.updated_at.slice(0, 10)} |`,
    );
  }

  lines.push(
    "",
    "_Review in the Engram dashboard (mark **Verified** or **Supersede**) or update via MCP `memory_upsert_context` / `memory_save_lesson`._",
    "",
  );
  return lines.join("\n");
}

export function formatDriftJson(report: DriftReport): string {
  return `${JSON.stringify(report, null, 2)}\n`;
}
