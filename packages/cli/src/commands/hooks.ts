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
import { resolveCliInvocation } from "../cli-invocation.js";
import { openLocalStorage } from "../storage/local.js";
import { createRemoteMcpClient } from "../storage/mcp-client.js";
import { runCheckDrift } from "./check-drift.js";

export type SingleHookTarget =
  | "claude"
  | "cursor"
  | "codex"
  | "gemini"
  | "copilot"
  | "windsurf"
  | "git";
export type HookTarget = SingleHookTarget | "all";

export const ALL_HOOK_TARGETS: readonly SingleHookTarget[] = [
  "claude",
  "cursor",
  "codex",
  "gemini",
  "copilot",
  "windsurf",
  "git",
];

export function parseHookTargets(raw?: string): SingleHookTarget[] {
  if (!raw || raw === "all") return [...ALL_HOOK_TARGETS];
  const parts = raw
    .split(",")
    .map((p) => p.trim().toLowerCase())
    .filter(Boolean);
  if (parts.length === 0 || parts.includes("all")) return [...ALL_HOOK_TARGETS];
  const out: SingleHookTarget[] = [];
  for (const part of parts) {
    if (!(ALL_HOOK_TARGETS as readonly string[]).includes(part)) {
      throw new Error(
        `Invalid --target: ${part}. Expected all or comma-separated list of: ${ALL_HOOK_TARGETS.join(", ")}.`,
      );
    }
    const target = part as SingleHookTarget;
    if (!out.includes(target)) out.push(target);
  }
  return out;
}

export interface InstallHooksOptions {
  target?: HookTarget | SingleHookTarget[];
  cwd?: string;
  projectSlug?: string;
  dataDir?: string;
  url?: string;
  dryRun?: boolean;
  /** Explicit CLI command/binary override for hook commands. */
  cliCommand?: string;
  /** Override PATH used to detect a global `engram` binary. */
  pathEnv?: string;
}

export interface HookFileChange {
  target: SingleHookTarget;
  path: string;
  action: "created" | "updated" | "removed" | "unchanged" | "skipped" | "would_write" | "would_remove";
  note?: string;
}

export interface HooksMutationResult {
  action: "install" | "uninstall";
  changes: HookFileChange[];
}

export const CURSOR_HOOK_MARKER = "<!-- engram-managed-hook -->";
export const MD_HOOK_START = "<!-- >>> engram-managed-hook >>> -->";
export const MD_HOOK_END = "<!-- <<< engram-managed-hook <<< -->";
export const GIT_HOOK_START = "# >>> engram-post-commit >>>";
export const GIT_HOOK_END = "# <<< engram-post-commit <<<";

function isEngramClaudeHookCommand(
  command: string,
  event: "session-start" | "pre-compact",
): boolean {
  if (command.includes(`@engram-team/cli hook ${event}`)) return true;
  if (!command.includes(`hook ${event}`)) return false;
  return /(?:^|[\s/'"])engram(?:\.exe)?['"]?\s+hook\s+/.test(command);
}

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
  const invocation = resolveCliInvocation({
    cliCommand: opts.cliCommand,
    pathEnv: opts.pathEnv,
  });
  const ensureEntry = (
    eventKey: string,
    event: "session-start" | "pre-compact",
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
        (h) =>
          typeof h["command"] === "string" &&
          isEngramClaudeHookCommand(h["command"], event),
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
    "session-start",
    `${invocation.shellPrefix} hook session-start${extraArgs}`,
  );
  const addedCompact = ensureEntry(
    "PreCompact",
    "pre-compact",
    `${invocation.shellPrefix} hook pre-compact${extraArgs}`,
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

  const stripEvent = (
    eventKey: string,
    event: "session-start" | "pre-compact",
  ) => {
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
          isEngramClaudeHookCommand(
            String((h as Record<string, unknown>)["command"]),
            event,
          ),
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

  stripEvent("SessionStart", "session-start");
  stripEvent("PreCompact", "pre-compact");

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

function buildWorkflowBody(projectSlug?: string): string[] {
  const projectHint = projectSlug ? ` for project \`${projectSlug}\`` : "";
  return [
    `# Engram Shared Memory${projectHint}`,
    "",
    "- At task start, call `memory_get_brief` (passing active file `paths` and `task_hint` when known). Expand indexed ids with `memory_get`.",
    "- Save durable architecture decisions and incidents with `memory_upsert_context` or `memory_save_lesson`, attaching `code_refs` (`[{ path, symbol? }]`) so PR drift checks catch stale guidance.",
    "- Before ending a long session or switching tools, update `handoff/latest` via `memory_upsert_context`.",
    "- Never store credentials or secrets in memory.",
  ];
}

function buildCursorRuleContent(projectSlug?: string): string {
  return [
    "---",
    `description: "Engram shared memory workflow${projectSlug ? ` (${projectSlug})` : ""}"`,
    "alwaysApply: true",
    "---",
    CURSOR_HOOK_MARKER,
    "",
    ...buildWorkflowBody(projectSlug),
    "",
  ].join("\n");
}

function buildWindsurfRuleContent(projectSlug?: string): string {
  return [
    "---",
    "trigger: always_on",
    `description: "Engram shared memory workflow${projectSlug ? ` (${projectSlug})` : ""}"`,
    "---",
    CURSOR_HOOK_MARKER,
    "",
    ...buildWorkflowBody(projectSlug),
    "",
  ].join("\n");
}

function installFencedMarkdownHook(
  target: SingleHookTarget,
  filePath: string,
  opts: InstallHooksOptions,
): HookFileChange {
  const block = [
    MD_HOOK_START,
    ...buildWorkflowBody(opts.projectSlug),
    MD_HOOK_END,
  ].join("\n");

  const existed = existsSync(filePath);
  const existing = existed ? readFileSync(filePath, "utf8") : "";
  const startIdx = existing.indexOf(MD_HOOK_START);
  const endIdx = existing.indexOf(MD_HOOK_END);

  let next: string;
  if (startIdx !== -1 && endIdx !== -1 && endIdx > startIdx) {
    const currentBlock = existing.slice(startIdx, endIdx + MD_HOOK_END.length);
    if (currentBlock === block) {
      return { target, path: filePath, action: "unchanged" };
    }
    const before = existing.slice(0, startIdx);
    const after = existing.slice(endIdx + MD_HOOK_END.length);
    next = `${before}${block}${after}`;
  } else {
    next = existing.trimEnd() ? `${existing.trimEnd()}\n\n${block}\n` : `${block}\n`;
  }

  if (opts.dryRun) {
    return { target, path: filePath, action: "would_write" };
  }
  mkdirSync(dirname(filePath), { recursive: true });
  writeFileSync(filePath, next, "utf8");
  return { target, path: filePath, action: existed ? "updated" : "created" };
}

function uninstallFencedMarkdownHook(
  target: SingleHookTarget,
  filePath: string,
  dryRun: boolean,
): HookFileChange {
  if (!existsSync(filePath)) {
    return { target, path: filePath, action: "unchanged" };
  }
  const existing = readFileSync(filePath, "utf8");
  const startIdx = existing.indexOf(MD_HOOK_START);
  const endIdx = existing.indexOf(MD_HOOK_END);
  if (startIdx === -1 || endIdx === -1 || endIdx < startIdx) {
    return { target, path: filePath, action: "unchanged" };
  }
  if (dryRun) {
    return { target, path: filePath, action: "would_remove" };
  }
  const before = existing.slice(0, startIdx).trimEnd();
  const after = existing.slice(endIdx + MD_HOOK_END.length).trimStart();
  const combined = [before, after].filter(Boolean).join("\n\n");
  if (!combined) {
    unlinkSync(filePath);
  } else {
    writeFileSync(filePath, `${combined}\n`, "utf8");
  }
  return { target, path: filePath, action: "removed" };
}

function installManagedRuleFile(
  target: SingleHookTarget,
  filePath: string,
  content: string,
  opts: InstallHooksOptions,
): HookFileChange {
  const existed = existsSync(filePath);
  if (existed && readFileSync(filePath, "utf8") === content) {
    return { target, path: filePath, action: "unchanged" };
  }
  if (opts.dryRun) {
    return { target, path: filePath, action: "would_write" };
  }
  mkdirSync(dirname(filePath), { recursive: true });
  writeFileSync(filePath, content, "utf8");
  return { target, path: filePath, action: existed ? "updated" : "created" };
}

function uninstallManagedRuleFile(
  target: SingleHookTarget,
  filePath: string,
  dryRun: boolean,
): HookFileChange {
  if (!existsSync(filePath)) {
    return { target, path: filePath, action: "unchanged" };
  }
  const existing = readFileSync(filePath, "utf8");
  if (!existing.includes(CURSOR_HOOK_MARKER)) {
    return {
      target,
      path: filePath,
      action: "skipped",
      note: "File is not managed by Engram",
    };
  }
  if (dryRun) {
    return { target, path: filePath, action: "would_remove" };
  }
  unlinkSync(filePath);
  return { target, path: filePath, action: "removed" };
}

function installCursorHook(
  cwd: string,
  opts: InstallHooksOptions,
): HookFileChange {
  return installManagedRuleFile(
    "cursor",
    join(cwd, ".cursor", "rules", "engram-memory.mdc"),
    buildCursorRuleContent(opts.projectSlug),
    opts,
  );
}

function uninstallCursorHook(
  cwd: string,
  dryRun: boolean,
): HookFileChange {
  return uninstallManagedRuleFile(
    "cursor",
    join(cwd, ".cursor", "rules", "engram-memory.mdc"),
    dryRun,
  );
}

function installWindsurfHook(
  cwd: string,
  opts: InstallHooksOptions,
): HookFileChange {
  return installManagedRuleFile(
    "windsurf",
    join(cwd, ".windsurf", "rules", "engram-memory.md"),
    buildWindsurfRuleContent(opts.projectSlug),
    opts,
  );
}

function uninstallWindsurfHook(
  cwd: string,
  dryRun: boolean,
): HookFileChange {
  return uninstallManagedRuleFile(
    "windsurf",
    join(cwd, ".windsurf", "rules", "engram-memory.md"),
    dryRun,
  );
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
  const invocation = resolveCliInvocation({
    cliCommand: opts.cliCommand,
    pathEnv: opts.pathEnv,
  });
  const block = [
    GIT_HOOK_START,
    `${invocation.shellPrefix} hook post-commit${extraArgs} || true`,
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

function normalizeHookTargets(
  target?: HookTarget | SingleHookTarget[],
): SingleHookTarget[] {
  if (!target || target === "all") return [...ALL_HOOK_TARGETS];
  if (Array.isArray(target)) return target;
  return [target];
}

/**
 * Install native agent & git hooks non-destructively (idempotent).
 */
export function installHooks(
  opts: InstallHooksOptions = {},
): HooksMutationResult {
  const targets = normalizeHookTargets(opts.target);
  const cwd = resolve(opts.cwd ?? process.cwd());
  const changes: HookFileChange[] = [];

  for (const t of targets) {
    switch (t) {
      case "claude":
        changes.push(installClaudeHook(cwd, opts));
        break;
      case "cursor":
        changes.push(installCursorHook(cwd, opts));
        break;
      case "codex":
        changes.push(
          installFencedMarkdownHook("codex", join(cwd, "AGENTS.md"), opts),
        );
        break;
      case "gemini":
        changes.push(
          installFencedMarkdownHook("gemini", join(cwd, "GEMINI.md"), opts),
        );
        break;
      case "copilot":
        changes.push(
          installFencedMarkdownHook(
            "copilot",
            join(cwd, ".github", "copilot-instructions.md"),
            opts,
          ),
        );
        break;
      case "windsurf":
        changes.push(installWindsurfHook(cwd, opts));
        break;
      case "git":
        changes.push(installGitHook(cwd, opts));
        break;
    }
  }

  return { action: "install", changes };
}

/**
 * Remove only Engram-managed hooks while preserving all user config.
 */
export function uninstallHooks(
  opts: Pick<InstallHooksOptions, "target" | "cwd" | "dryRun"> = {},
): HooksMutationResult {
  const targets = normalizeHookTargets(opts.target);
  const cwd = resolve(opts.cwd ?? process.cwd());
  const dryRun = Boolean(opts.dryRun);
  const changes: HookFileChange[] = [];

  for (const t of targets) {
    switch (t) {
      case "claude":
        changes.push(uninstallClaudeHook(cwd, dryRun));
        break;
      case "cursor":
        changes.push(uninstallCursorHook(cwd, dryRun));
        break;
      case "codex":
        changes.push(
          uninstallFencedMarkdownHook("codex", join(cwd, "AGENTS.md"), dryRun),
        );
        break;
      case "gemini":
        changes.push(
          uninstallFencedMarkdownHook("gemini", join(cwd, "GEMINI.md"), dryRun),
        );
        break;
      case "copilot":
        changes.push(
          uninstallFencedMarkdownHook(
            "copilot",
            join(cwd, ".github", "copilot-instructions.md"),
            dryRun,
          ),
        );
        break;
      case "windsurf":
        changes.push(uninstallWindsurfHook(cwd, dryRun));
        break;
      case "git":
        changes.push(uninstallGitHook(cwd, dryRun));
        break;
    }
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

      const md = await client.callToolText("memory_get_brief", {
        project_slug: slug,
        detail: "compact",
        format: "markdown",
        max_tokens: maxTokens,
        ...(activePaths.length > 0 ? { paths: activePaths } : {}),
      });
      return { injected: Boolean(md.trim()), projectSlug: slug, output: md };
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
