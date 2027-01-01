import { execFileSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import {
  formatBriefMarkdown,
  memoryOps,
  normalizeRepoUrl,
  toProjectSlug,
  type AuthContext,
  type CodeRef,
  type DbPool,
} from "@engram/core";
import { openLocalStorage } from "../storage/local.js";
import { createRemoteMcpClient } from "../storage/mcp-client.js";
import { runCheckDrift } from "./check-drift.js";

export type HookTarget = "claude" | "cursor" | "git" | "all";

export interface InstallHooksOptions {
  target?: HookTarget;
  cwd?: string;
  projectSlug?: string;
  dataDir?: string;
  url?: string;
  dryRun?: boolean;
}

export interface HookFileChange {
  target: Exclude<HookTarget, "all">;
  path: string;
  action: "created" | "updated" | "removed" | "unchanged" | "skipped" | "would_write" | "would_remove";
  note?: string;
}

export interface HooksMutationResult {
  action: "install" | "uninstall";
  changes: HookFileChange[];
}

export const CURSOR_HOOK_MARKER = "<!-- engram-managed-hook -->";
export const GIT_HOOK_START = "# >>> engram-post-commit >>>";
export const GIT_HOOK_END = "# <<< engram-post-commit <<<";

const CLAUDE_SESSION_START_MATCH = "@engram-team/cli hook session-start";
const CLAUDE_PRE_COMPACT_MATCH = "@engram-team/cli hook pre-compact";

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

function buildHookArgs(opts: {
  projectSlug?: string;
  dataDir?: string;
  url?: string;
}): string {
  const parts: string[] = [];
  if (opts.projectSlug) {
    parts.push(`--project ${shellQuote(opts.projectSlug)}`);
  }
  if (opts.dataDir) {
    parts.push(`--data-dir ${shellQuote(resolve(opts.dataDir))}`);
  }
  if (opts.url) {
    parts.push(`--url ${shellQuote(opts.url)}`);
  }
  return parts.length > 0 ? ` ${parts.join(" ")}` : "";
}

function installClaudeHook(
  cwd: string,
  opts: InstallHooksOptions,
): HookFileChange {
  const filePath = join(cwd, ".claude", "settings.json");
  const existed = existsSync(filePath);
  let settings: Record<string, unknown> = {};

  if (existed) {
    const raw = readFileSync(filePath, "utf8").trim();
    if (raw) {
      const parsed = JSON.parse(raw) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        settings = parsed as Record<string, unknown>;
      } else {
        throw new Error(`Existing JSON at ${filePath} is not an object`);
      }
    }
  }

  const hooksObj =
    settings["hooks"] &&
    typeof settings["hooks"] === "object" &&
    !Array.isArray(settings["hooks"])
      ? { ...(settings["hooks"] as Record<string, unknown>) }
      : {};

  const extraArgs = buildHookArgs(opts);
  const ensureEntry = (
    eventKey: string,
    marker: string,
    command: string,
  ): boolean => {
    const current = Array.isArray(hooksObj[eventKey])
      ? (hooksObj[eventKey] as Array<Record<string, unknown>>)
      : [];

    const alreadyPresent = current.some((entry) => {
      const inner = Array.isArray(entry["hooks"])
        ? (entry["hooks"] as Array<Record<string, unknown>>)
        : [];
      return inner.some(
        (h) => typeof h["command"] === "string" && h["command"].includes(marker),
      );
    });
    if (alreadyPresent) return false;

    hooksObj[eventKey] = [
      ...current,
      {
        hooks: [
          {
            type: "command",
            command,
          },
        ],
      },
    ];
    return true;
  };

  const addedStart = ensureEntry(
    "SessionStart",
    CLAUDE_SESSION_START_MATCH,
    `npx -y @engram-team/cli hook session-start${extraArgs}`,
  );
  const addedCompact = ensureEntry(
    "PreCompact",
    CLAUDE_PRE_COMPACT_MATCH,
    `npx -y @engram-team/cli hook pre-compact${extraArgs}`,
  );

  if (!addedStart && !addedCompact) {
    return { target: "claude", path: filePath, action: "unchanged" };
  }

  if (opts.dryRun) {
    return { target: "claude", path: filePath, action: "would_write" };
  }

  const merged = {
    ...settings,
    hooks: hooksObj,
  };
  mkdirSync(dirname(filePath), { recursive: true });
  writeFileSync(filePath, `${JSON.stringify(merged, null, 2)}\n`, "utf8");
  return {
    target: "claude",
    path: filePath,
    action: existed ? "updated" : "created",
  };
}

function uninstallClaudeHook(
  cwd: string,
  dryRun: boolean,
): HookFileChange {
  const filePath = join(cwd, ".claude", "settings.json");
  if (!existsSync(filePath)) {
    return { target: "claude", path: filePath, action: "unchanged" };
  }
  const raw = readFileSync(filePath, "utf8").trim();
  if (!raw) {
    return { target: "claude", path: filePath, action: "unchanged" };
  }
  const settings = JSON.parse(raw) as Record<string, unknown>;
  const hooksObj = settings["hooks"];
  if (!hooksObj || typeof hooksObj !== "object" || Array.isArray(hooksObj)) {
    return { target: "claude", path: filePath, action: "unchanged" };
  }

  const nextHooks = { ...(hooksObj as Record<string, unknown>) };
  let changed = false;

  const stripEvent = (eventKey: string, marker: string) => {
    const arr = nextHooks[eventKey];
    if (!Array.isArray(arr)) return;
    const filtered = arr.filter((entry) => {
      if (!entry || typeof entry !== "object") return true;
      const inner = (entry as Record<string, unknown>)["hooks"];
      if (!Array.isArray(inner)) return true;
      const isEngram = inner.some(
        (h) =>
          h &&
          typeof h === "object" &&
          typeof (h as Record<string, unknown>)["command"] === "string" &&
          String((h as Record<string, unknown>)["command"]).includes(marker),
      );
      return !isEngram;
    });
    if (filtered.length !== arr.length) {
      changed = true;
      if (filtered.length === 0) {
        delete nextHooks[eventKey];
      } else {
        nextHooks[eventKey] = filtered;
      }
    }
  };

  stripEvent("SessionStart", CLAUDE_SESSION_START_MATCH);
  stripEvent("PreCompact", CLAUDE_PRE_COMPACT_MATCH);

  if (!changed) {
    return { target: "claude", path: filePath, action: "unchanged" };
  }
  if (dryRun) {
    return { target: "claude", path: filePath, action: "would_remove" };
  }

  const nextSettings: Record<string, unknown> = { ...settings };
  if (Object.keys(nextHooks).length === 0) {
    delete nextSettings["hooks"];
  } else {
    nextSettings["hooks"] = nextHooks;
  }
  writeFileSync(filePath, `${JSON.stringify(nextSettings, null, 2)}\n`, "utf8");
  return { target: "claude", path: filePath, action: "removed" };
}

function buildCursorRuleContent(projectSlug?: string): string {
  const projectHint = projectSlug
    ? ` for project \`${projectSlug}\``
    : "";
  return [
    "---",
    `description: "Engram shared memory workflow${projectSlug ? ` (${projectSlug})` : ""}"`,
    "alwaysApply: true",
    "---",
    CURSOR_HOOK_MARKER,
    "",
    `# Engram Shared Memory${projectHint}`,
    "",
    "- At task start, call `memory_get_brief` (passing active file `paths` and `task_hint` when known). Expand indexed ids with `memory_get`.",
    "- Save durable architecture decisions and incidents with `memory_upsert_context` or `memory_save_lesson`, attaching `code_refs` (`[{ path, symbol? }]`) so PR drift checks catch stale guidance.",
    "- Before ending a long session or switching tools, update `handoff/latest` via `memory_upsert_context`.",
    "- Never store credentials or secrets in memory.",
    "",
  ].join("\n");
}

function installCursorHook(
  cwd: string,
  opts: InstallHooksOptions,
): HookFileChange {
  const filePath = join(cwd, ".cursor", "rules", "engram-memory.mdc");
  const content = buildCursorRuleContent(opts.projectSlug);
  const existed = existsSync(filePath);
  if (existed && readFileSync(filePath, "utf8") === content) {
    return { target: "cursor", path: filePath, action: "unchanged" };
  }
  if (opts.dryRun) {
    return { target: "cursor", path: filePath, action: "would_write" };
  }
  mkdirSync(dirname(filePath), { recursive: true });
  writeFileSync(filePath, content, "utf8");
  return {
    target: "cursor",
    path: filePath,
    action: existed ? "updated" : "created",
  };
}

function uninstallCursorHook(
  cwd: string,
  dryRun: boolean,
): HookFileChange {
  const filePath = join(cwd, ".cursor", "rules", "engram-memory.mdc");
  if (!existsSync(filePath)) {
    return { target: "cursor", path: filePath, action: "unchanged" };
  }
  const existing = readFileSync(filePath, "utf8");
  if (!existing.includes(CURSOR_HOOK_MARKER)) {
    return {
      target: "cursor",
      path: filePath,
      action: "skipped",
      note: "File is not managed by Engram",
    };
  }
  if (dryRun) {
    return { target: "cursor", path: filePath, action: "would_remove" };
  }
  unlinkSync(filePath);
  return { target: "cursor", path: filePath, action: "removed" };
}

function installGitHook(
  cwd: string,
  opts: InstallHooksOptions,
): HookFileChange {
  const gitDir = join(cwd, ".git");
  const hookPath = join(gitDir, "hooks", "post-commit");
  if (!existsSync(gitDir)) {
    return {
      target: "git",
      path: hookPath,
      action: "skipped",
      note: "Not a git repository (.git not found)",
    };
  }

  const extraArgs = buildHookArgs(opts);
  const block = [
    GIT_HOOK_START,
    `npx -y @engram-team/cli hook post-commit${extraArgs} || true`,
    GIT_HOOK_END,
  ].join("\n");

  const existed = existsSync(hookPath);
  const existing = existed ? readFileSync(hookPath, "utf8") : "";
  if (existing.includes(GIT_HOOK_START) && existing.includes(GIT_HOOK_END)) {
    return { target: "git", path: hookPath, action: "unchanged" };
  }

  if (opts.dryRun) {
    return { target: "git", path: hookPath, action: "would_write" };
  }

  mkdirSync(dirname(hookPath), { recursive: true });
  const next = existed
    ? `${existing.trimEnd()}\n\n${block}\n`
    : `#!/bin/sh\n\n${block}\n`;
  writeFileSync(hookPath, next, "utf8");
  chmodSync(hookPath, 0o755);
  return {
    target: "git",
    path: hookPath,
    action: existed ? "updated" : "created",
  };
}

function uninstallGitHook(
  cwd: string,
  dryRun: boolean,
): HookFileChange {
  const hookPath = join(cwd, ".git", "hooks", "post-commit");
  if (!existsSync(hookPath)) {
    return { target: "git", path: hookPath, action: "unchanged" };
  }
  const existing = readFileSync(hookPath, "utf8");
  const startIdx = existing.indexOf(GIT_HOOK_START);
  const endIdx = existing.indexOf(GIT_HOOK_END);
  if (startIdx === -1 || endIdx === -1 || endIdx < startIdx) {
    return { target: "git", path: hookPath, action: "unchanged" };
  }
  if (dryRun) {
    return { target: "git", path: hookPath, action: "would_remove" };
  }

  const before = existing.slice(0, startIdx).trimEnd();
  const after = existing.slice(endIdx + GIT_HOOK_END.length).trimStart();
  const combined = [before, after].filter(Boolean).join("\n\n");
  writeFileSync(hookPath, combined ? `${combined}\n` : "#!/bin/sh\n", "utf8");
  chmodSync(hookPath, 0o755);
  return { target: "git", path: hookPath, action: "removed" };
}

/**
 * Install native agent & git hooks non-destructively (idempotent).
 */
export function installHooks(
  opts: InstallHooksOptions = {},
): HooksMutationResult {
  const target: HookTarget = opts.target ?? "all";
  const cwd = resolve(opts.cwd ?? process.cwd());
  const changes: HookFileChange[] = [];

  if (target === "claude" || target === "all") {
    changes.push(installClaudeHook(cwd, opts));
  }
  if (target === "cursor" || target === "all") {
    changes.push(installCursorHook(cwd, opts));
  }
  if (target === "git" || target === "all") {
    changes.push(installGitHook(cwd, opts));
  }

  return { action: "install", changes };
}

/**
 * Remove only Engram-managed hooks while preserving all user config.
 */
export function uninstallHooks(
  opts: Pick<InstallHooksOptions, "target" | "cwd" | "dryRun"> = {},
): HooksMutationResult {
  const target: HookTarget = opts.target ?? "all";
  const cwd = resolve(opts.cwd ?? process.cwd());
  const dryRun = Boolean(opts.dryRun);
  const changes: HookFileChange[] = [];

  if (target === "claude" || target === "all") {
    changes.push(uninstallClaudeHook(cwd, dryRun));
  }
  if (target === "cursor" || target === "all") {
    changes.push(uninstallCursorHook(cwd, dryRun));
  }
  if (target === "git" || target === "all") {
    changes.push(uninstallGitHook(cwd, dryRun));
  }

  return { action: "uninstall", changes };
}

function tryGit(cwd: string, args: string[]): string | null {
  try {
    return execFileSync("git", args, {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch {
    return null;
  }
}

export interface HookRuntimeOptions {
  projectSlug?: string;
  cwd?: string;
  maxTokens?: number;
  markStale?: boolean;
  reason?: string;
  dataDir?: string;
  inMemory?: boolean;
  url?: string;
  apiKey?: string;
  fetchImpl?: typeof fetch;
  pool?: DbPool;
  auth?: AuthContext;
}

function matchProjectSlugFromList(
  projects: Array<{ slug: string; repo_url?: string | null }>,
  opts: { cwd: string; projectSlug?: string },
): string | null {
  if (opts.projectSlug) return opts.projectSlug;
  if (projects.length === 0) return null;

  const remoteUrl = tryGit(opts.cwd, ["remote", "get-url", "origin"]);
  if (remoteUrl) {
    const normRemote = normalizeRepoUrl(remoteUrl);
    const byRepo = projects.find(
      (p) => p.repo_url && normalizeRepoUrl(p.repo_url) === normRemote,
    );
    if (byRepo) return byRepo.slug;
  }

  const dirSlug = toProjectSlug(basename(opts.cwd));
  const byDir = projects.find((p) => p.slug === dirSlug);
  if (byDir) return byDir.slug;

  if (projects.length === 1) return projects[0]!.slug;
  return null;
}

function collectModifiedFiles(cwd: string): string[] {
  const out = tryGit(cwd, ["diff", "--name-only", "HEAD"]);
  if (!out) return [];
  return Array.from(
    new Set(
      out
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter(Boolean),
    ),
  ).slice(0, 20);
}

/**
 * SessionStart hook handler: inject a compact Engram brief (fail-open).
 */
export async function runHookSessionStart(
  opts: HookRuntimeOptions = {},
): Promise<{ injected: boolean; projectSlug: string | null; output: string }> {
  const cwd = resolve(opts.cwd ?? process.cwd());
  const maxTokens = opts.maxTokens ?? 1200;
  const activePaths = collectModifiedFiles(cwd);

  try {
    if (opts.url && opts.apiKey) {
      const client = createRemoteMcpClient({
        url: opts.url,
        apiKey: opts.apiKey,
        fetchImpl: opts.fetchImpl,
      });
      const listRes = await client.callTool<{
        projects?: Array<{ slug: string; repo_url?: string | null }>;
      }>("project_list", { include_archived: false });
      const slug = matchProjectSlugFromList(listRes.projects ?? [], {
        cwd,
        projectSlug: opts.projectSlug,
      });
      if (!slug) return { injected: false, projectSlug: null, output: "" };

      const brief = await client.callTool<Record<string, unknown>>(
        "memory_get_brief",
        {
          project_slug: slug,
          detail: "compact",
          format: "json",
          max_tokens: maxTokens,
          ...(activePaths.length > 0 ? { paths: activePaths } : {}),
        },
      );
      const md =
        typeof brief["markdown"] === "string"
          ? brief["markdown"]
          : formatBriefMarkdown(brief as unknown as Parameters<typeof formatBriefMarkdown>[0]);
      return { injected: true, projectSlug: slug, output: md };
    }

    const useExternal = Boolean(opts.pool && opts.auth);
    const local = useExternal
      ? null
      : await openLocalStorage({
          dataDir: opts.dataDir,
          inMemory: opts.inMemory,
        });
    const pool = opts.pool ?? local!.pool;
    const auth = opts.auth ?? local!.auth;
    try {
      const { projects } = await memoryOps.projectList(pool, auth, {
        include_archived: false,
      });
      const slug = matchProjectSlugFromList(projects, {
        cwd,
        projectSlug: opts.projectSlug,
      });
      if (!slug) return { injected: false, projectSlug: null, output: "" };

      const brief = await memoryOps.getBrief(pool, auth, {
        project_slug: slug,
        detail: "compact",
        format: "markdown",
        max_tokens: maxTokens,
        ...(activePaths.length > 0 ? { paths: activePaths } : {}),
      });
      if (brief.items.length === 0) {
        return { injected: false, projectSlug: slug, output: "" };
      }
      return {
        injected: true,
        projectSlug: slug,
        output: formatBriefMarkdown(brief),
      };
    } finally {
      if (local) await local.close();
    }
  } catch {
    // Strictly fail-open so agent startup is never blocked.
    return { injected: false, projectSlug: null, output: "" };
  }
}

/**
 * PreCompact hook handler: persist a compact git-backed `handoff/latest` (fail-open).
 */
export async function runHookPreCompact(
  opts: HookRuntimeOptions = {},
): Promise<{ saved: boolean; projectSlug: string | null; reason?: string }> {
  const cwd = resolve(opts.cwd ?? process.cwd());
  try {
    const branch = tryGit(cwd, ["rev-parse", "--abbrev-ref", "HEAD"]);
    const lastCommit = tryGit(cwd, ["log", "-1", "--oneline"]);
    const statusShort = tryGit(cwd, ["status", "--short"]);
    const modifiedFiles = collectModifiedFiles(cwd);

    if (!branch && !lastCommit && !statusShort) {
      return { saved: false, projectSlug: null, reason: "no_git_context" };
    }

    const lines: string[] = [
      `Auto-saved before compaction (${new Date().toISOString()}).`,
    ];
    if (branch) lines.push(`Branch: ${branch}`);
    if (lastCommit) lines.push(`Last commit: ${lastCommit}`);
    if (statusShort) {
      const statusLines = statusShort.split(/\r?\n/).slice(0, 20).join("\n");
      lines.push("", "Working tree:", statusLines);
    }
    const content = lines.join("\n").slice(0, 4000);
    const codeRefs: CodeRef[] = modifiedFiles
      .slice(0, 10)
      .map((path) => ({ path }));

    if (opts.url && opts.apiKey) {
      const client = createRemoteMcpClient({
        url: opts.url,
        apiKey: opts.apiKey,
        fetchImpl: opts.fetchImpl,
      });
      const listRes = await client.callTool<{
        projects?: Array<{ slug: string; repo_url?: string | null }>;
      }>("project_list", { include_archived: false });
      const slug = matchProjectSlugFromList(listRes.projects ?? [], {
        cwd,
        projectSlug: opts.projectSlug,
      });
      if (!slug) {
        return { saved: false, projectSlug: null, reason: "no_matching_project" };
      }
      if (opts.projectSlug) {
        await client.callTool("project_upsert", {
          slug,
          name: slug,
        });
      }
      await client.callTool("memory_upsert_context", {
        project_slug: slug,
        key: "handoff/latest",
        title: `Session handoff (${branch ?? "repo"})`,
        content,
        tags: ["handoff"],
        source_agent: "engram-hook",
        memory_type: "handoff",
        ...(codeRefs.length > 0 ? { code_refs: codeRefs } : {}),
      });
      return { saved: true, projectSlug: slug };
    }

    const useExternal = Boolean(opts.pool && opts.auth);
    const local = useExternal
      ? null
      : await openLocalStorage({
          dataDir: opts.dataDir,
          inMemory: opts.inMemory,
        });
    const pool = opts.pool ?? local!.pool;
    const auth = opts.auth ?? local!.auth;
    try {
      const { projects } = await memoryOps.projectList(pool, auth, {
        include_archived: false,
      });
      const slug = matchProjectSlugFromList(projects, {
        cwd,
        projectSlug: opts.projectSlug,
      });
      if (!slug) {
        return { saved: false, projectSlug: null, reason: "no_matching_project" };
      }
      if (opts.projectSlug && !projects.some((p) => p.slug === slug)) {
        await memoryOps.projectUpsert(pool, auth, { slug, name: slug });
      }
      await memoryOps.upsertContext(pool, auth, {
        project_slug: slug,
        key: "handoff/latest",
        title: `Session handoff (${branch ?? "repo"})`,
        content,
        tags: ["handoff"],
        source_agent: "engram-hook",
        memory_type: "handoff",
        ...(codeRefs.length > 0 ? { code_refs: codeRefs } : {}),
      });
      return { saved: true, projectSlug: slug };
    } finally {
      if (local) await local.close();
    }
  } catch (err) {
    return {
      saved: false,
      projectSlug: null,
      reason: err instanceof Error ? err.message : String(err),
    };
  }
}

/**
 * Post-commit hook handler: check latest commit for drifted code-grounded memories (fail-open).
 */
export async function runHookPostCommit(
  opts: HookRuntimeOptions = {},
): Promise<{ drifted: number; output: string }> {
  const cwd = resolve(opts.cwd ?? process.cwd());
  try {
    const report = await runCheckDrift({
      baseRef: "HEAD~1",
      headRef: "HEAD",
      cwd,
      projectSlug: opts.projectSlug,
      markStale: opts.markStale,
      dataDir: opts.dataDir,
      inMemory: opts.inMemory,
      url: opts.url,
      apiKey: opts.apiKey,
      fetchImpl: opts.fetchImpl,
      pool: opts.pool,
      auth: opts.auth,
    });
    if (report.drifted_memories.length === 0) {
      return { drifted: 0, output: "" };
    }
    const top = report.drifted_memories
      .slice(0, 5)
      .map((m) => `  - [${m.severity.toUpperCase()}] ${m.title} (${m.reason})`)
      .join("\n");
    const more =
      report.drifted_memories.length > 5
        ? `\n  … and ${report.drifted_memories.length - 5} more`
        : "";
    return {
      drifted: report.drifted_memories.length,
      output: `[engram] ${report.drifted_memories.length} code-grounded memory(ies) may be affected by this commit:\n${top}${more}\n`,
    };
  } catch {
    // Strictly fail-open so commits never fail.
    return { drifted: 0, output: "" };
  }
}
