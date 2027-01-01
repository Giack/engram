import { execFileSync } from "node:child_process";
import {
  evaluateCodeDrift,
  memoryOps,
  parseCodeRefsRow,
  parseGitNameStatus,
  type AuthContext,
  type ChangedCodeFile,
  type CodeRef,
  type DbPool,
  type DriftCandidateMemory,
  type DriftReport,
} from "@engram/core";
import { openLocalStorage } from "../storage/local.js";
import { createRemoteMcpClient } from "../storage/mcp-client.js";
import { loadSnapshotFromMcp } from "./data-access.js";

export interface CheckDriftCommandOptions {
  baseRef?: string;
  headRef?: string;
  cwd?: string;
  /** Explicit changed files list (skips shelling out to `git`). */
  files?: ChangedCodeFile[];
  projectSlug?: string;
  markStale?: boolean;
  dashboardUrl?: string;
  dataDir?: string;
  inMemory?: boolean;
  url?: string;
  apiKey?: string;
  fetchImpl?: typeof fetch;
  /** Optional pre-opened local pool + auth (tests). */
  pool?: DbPool;
  auth?: AuthContext;
}

export function collectChangedFilesFromGit(opts: {
  cwd?: string;
  baseRef?: string;
  headRef?: string;
}): ChangedCodeFile[] {
  const cwd = opts.cwd ?? process.cwd();
  const runGit = (args: string[]): string =>
    execFileSync("git", args, {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });

  if (opts.baseRef) {
    const head = opts.headRef ?? "HEAD";
    try {
      const out = runGit(["diff", "--name-status", `${opts.baseRef}...${head}`]);
      return parseGitNameStatus(out);
    } catch {
      const out = runGit(["diff", "--name-status", opts.baseRef, head]);
      return parseGitNameStatus(out);
    }
  }

  try {
    const working = runGit(["diff", "--name-status", "HEAD"]).trim();
    if (working) {
      return parseGitNameStatus(working);
    }
  } catch {
    // ignore (e.g. unborn HEAD)
  }

  try {
    const lastCommit = runGit(["diff", "--name-status", "HEAD~1", "HEAD"]);
    return parseGitNameStatus(lastCommit);
  } catch {
    return [];
  }
}

interface RemoteGetMemory {
  id: string;
  code_refs?: CodeRef[];
}

/**
 * Check active code-grounded memories against changed git files.
 * Works against both local embedded PGLite and remote Team/Cloud MCP endpoints.
 */
export async function runCheckDrift(
  opts: CheckDriftCommandOptions = {},
): Promise<DriftReport> {
  const changedFiles =
    opts.files ??
    collectChangedFilesFromGit({
      cwd: opts.cwd,
      baseRef: opts.baseRef,
      headRef: opts.headRef,
    });

  if (opts.pool && opts.auth) {
    return memoryOps.checkDrift(opts.pool, opts.auth, {
      changed_files: changedFiles,
      project_slug: opts.projectSlug,
      mark_stale: Boolean(opts.markStale),
    });
  }

  if (opts.url) {
    if (!opts.apiKey) {
      throw new Error(
        "ENGRAM_API_KEY (or --api-key) is required for remote check-drift",
      );
    }
    const client = createRemoteMcpClient({
      url: opts.url,
      apiKey: opts.apiKey,
      fetchImpl: opts.fetchImpl,
    });
    const snapshot = await loadSnapshotFromMcp(client, {
      projectSlug: opts.projectSlug,
      includePersonal: false,
    });

    const slugByProjectId = new Map(
      snapshot.projects.map((p) => [p.id, p.slug]),
    );

    const rawMemories = [
      ...snapshot.projectContexts.map((c) => ({
        project_slug: c.project_slug,
        memory: c.memory,
      })),
      ...snapshot.workspaceLessons.map((m) => ({
        project_slug: m.project_id ? (slugByProjectId.get(m.project_id) ?? null) : null,
        memory: m,
      })),
    ];

    // Enrich missing code_refs via memory_get in batches of 20.
    const needsEnrich = rawMemories
      .filter((entry) => entry.memory.code_refs.length === 0)
      .map((entry) => entry.memory.id);
    const enrichedRefs = new Map<string, CodeRef[]>();
    for (let i = 0; i < needsEnrich.length; i += 20) {
      const batch = needsEnrich.slice(i, i + 20);
      try {
        const res = await client.callTool<{ memories?: RemoteGetMemory[] }>(
          "memory_get",
          { ids: batch, format: "json" },
        );
        for (const m of res.memories ?? []) {
          if (m.code_refs && m.code_refs.length > 0) {
            enrichedRefs.set(m.id, parseCodeRefsRow(m.code_refs));
          }
        }
      } catch {
        // Older remote server without code_refs field — treat as empty.
      }
    }

    const candidates: DriftCandidateMemory[] = rawMemories
      .map(({ project_slug, memory }) => ({
        id: memory.id,
        scope: memory.scope,
        project_slug,
        logical_key: memory.logical_key,
        title: memory.title,
        memory_type: memory.memory_type,
        source_agent: memory.source_agent,
        updated_at: memory.updated_at,
        verified_at: memory.verified_at,
        code_refs:
          memory.code_refs.length > 0
            ? memory.code_refs
            : (enrichedRefs.get(memory.id) ?? []),
      }))
      .filter((c) => c.code_refs.length > 0);

    return evaluateCodeDrift(changedFiles, candidates);
  }

  const local = await openLocalStorage({
    dataDir: opts.dataDir,
    inMemory: opts.inMemory,
  });
  try {
    return await memoryOps.checkDrift(local.pool, local.auth, {
      changed_files: changedFiles,
      project_slug: opts.projectSlug,
      mark_stale: Boolean(opts.markStale),
    });
  } finally {
    await local.close();
  }
}
