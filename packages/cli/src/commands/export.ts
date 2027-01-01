import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import type { Memory } from "@engram/core";
import { openLocalStorage } from "../storage/local.js";
import { createRemoteMcpClient } from "../storage/mcp-client.js";
import {
  loadSnapshotFromDb,
  loadSnapshotFromMcp,
  type SnapshotData,
} from "./data-access.js";

export interface ExportCommandOptions {
  outDir: string;
  projectSlug?: string;
  includePersonal?: boolean;
  dataDir?: string;
  inMemory?: boolean;
  url?: string;
  apiKey?: string;
  fetchImpl?: typeof fetch;
  /** Optional pre-opened snapshot (internal/testing). */
  snapshot?: SnapshotData;
}

export interface ExportManifest {
  exported_at: string;
  project_filter: string | null;
  include_personal: boolean;
  counts: {
    projects: number;
    project_contexts: number;
    workspace_lessons: number;
    user_lessons: number;
  };
  files: string[];
}

function yamlScalar(value: string): string {
  return JSON.stringify(value);
}

function sanitizeSegment(segment: string): string {
  const cleaned = segment
    .toLowerCase()
    .replace(/\.{2,}/g, "-")
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^[._-]+|[._-]+$/g, "");
  if (!cleaned) {
    return "item";
  }
  return cleaned;
}

function sanitizeLogicalKeyPath(logicalKey: string): string {
  const parts = logicalKey
    .split("/")
    .map((part) => part.trim())
    .filter((part) => part.length > 0 && part !== "." && part !== "..")
    .map(sanitizeSegment);
  return parts.length > 0 ? parts.join("/") : "context";
}

function safeJoin(baseDir: string, relativePath: string): string {
  const root = resolve(baseDir);
  const full = resolve(root, relativePath);
  if (full !== root && !full.startsWith(root + sep)) {
    throw new Error(`Refusing to write outside export directory: ${relativePath}`);
  }
  return full;
}

function renderMarkdownWithFrontmatter(
  memory: Memory,
  extra: { project?: string } = {},
): string {
  const lines: string[] = ["---"];
  lines.push(`id: ${yamlScalar(memory.id)}`);
  lines.push(`scope: ${yamlScalar(memory.scope)}`);
  if (extra.project) {
    lines.push(`project: ${yamlScalar(extra.project)}`);
  }
  if (memory.logical_key) {
    lines.push(`logical_key: ${yamlScalar(memory.logical_key)}`);
  }
  lines.push(`title: ${yamlScalar(memory.title)}`);
  lines.push(`tags: [${memory.tags.map(yamlScalar).join(", ")}]`);
  if (memory.memory_type) {
    lines.push(`memory_type: ${yamlScalar(memory.memory_type)}`);
  }
  lines.push(`origin: ${yamlScalar(memory.origin)}`);
  lines.push(`source_agent: ${yamlScalar(memory.source_agent)}`);
  lines.push(`pinned: ${memory.pinned ? "true" : "false"}`);
  lines.push(`updated_at: ${yamlScalar(memory.updated_at.toISOString())}`);
  if (memory.expires_at) {
    lines.push(`expires_at: ${yamlScalar(memory.expires_at.toISOString())}`);
  }
  if (memory.superseded_by) {
    lines.push(`superseded_by: ${yamlScalar(memory.superseded_by)}`);
  }
  if (memory.code_refs.length > 0) {
    lines.push(`code_refs:`);
    for (const ref of memory.code_refs) {
      lines.push(`  - path: ${yamlScalar(ref.path)}`);
      if (ref.symbol) lines.push(`    symbol: ${yamlScalar(ref.symbol)}`);
      if (ref.repo) lines.push(`    repo: ${yamlScalar(ref.repo)}`);
      if (ref.git_sha) lines.push(`    git_sha: ${yamlScalar(ref.git_sha)}`);
    }
  }
  lines.push("---", "");
  lines.push(`# ${memory.title}`, "");
  lines.push(memory.content.trimEnd(), "");
  return lines.join("\n");
}

function writeSnapshotToDisk(
  outDir: string,
  snapshot: SnapshotData,
  opts: { projectSlug?: string; includePersonal: boolean },
): ExportManifest {
  const root = resolve(outDir);
  mkdirSync(root, { recursive: true });

  const files: string[] = [];

  const writeRel = (relPath: string, content: string): void => {
    const abs = safeJoin(root, relPath);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, content, "utf8");
    files.push(relPath);
  };

  for (const item of snapshot.projectContexts) {
    const projSeg = sanitizeSegment(item.project_slug);
    const keyRel = sanitizeLogicalKeyPath(item.memory.logical_key ?? item.memory.id);
    const relPath = `projects/${projSeg}/${keyRel}.md`;
    writeRel(
      relPath,
      renderMarkdownWithFrontmatter(item.memory, { project: item.project_slug }),
    );
  }

  for (const lesson of snapshot.workspaceLessons) {
    const slug = sanitizeSegment(lesson.title).slice(0, 60);
    const shortId = lesson.id ? sanitizeSegment(lesson.id).slice(0, 8) : "lesson";
    const relPath = `workspace-lessons/${slug}-${shortId}.md`;
    writeRel(relPath, renderMarkdownWithFrontmatter(lesson));
  }

  if (opts.includePersonal) {
    for (const lesson of snapshot.userLessons) {
      const slug = sanitizeSegment(lesson.title).slice(0, 60);
      const shortId = lesson.id ? sanitizeSegment(lesson.id).slice(0, 8) : "lesson";
      const relPath = `user-lessons/${slug}-${shortId}.md`;
      writeRel(relPath, renderMarkdownWithFrontmatter(lesson));
    }
  }

  const manifest: ExportManifest = {
    exported_at: new Date().toISOString(),
    project_filter: opts.projectSlug ?? null,
    include_personal: opts.includePersonal,
    counts: {
      projects: snapshot.projects.length,
      project_contexts: snapshot.projectContexts.length,
      workspace_lessons: snapshot.workspaceLessons.length,
      user_lessons: opts.includePersonal ? snapshot.userLessons.length : 0,
    },
    files,
  };

  writeRel("engram-export.json", `${JSON.stringify(manifest, null, 2)}\n`);
  return manifest;
}

/**
 * Export Engram projects, context entries, and lessons to deterministic
 * Markdown files with YAML frontmatter (zero lock-in, Git/Obsidian-ready).
 */
export async function runExport(
  opts: ExportCommandOptions,
): Promise<ExportManifest> {
  const includePersonal = Boolean(opts.includePersonal);

  if (opts.snapshot) {
    return writeSnapshotToDisk(opts.outDir, opts.snapshot, {
      projectSlug: opts.projectSlug,
      includePersonal,
    });
  }

  if (opts.url) {
    if (!opts.apiKey) {
      throw new Error("ENGRAM_API_KEY (or --api-key) is required for remote export");
    }
    const client = createRemoteMcpClient({
      url: opts.url,
      apiKey: opts.apiKey,
      fetchImpl: opts.fetchImpl,
    });
    const snapshot = await loadSnapshotFromMcp(client, {
      projectSlug: opts.projectSlug,
      includePersonal,
    });
    return writeSnapshotToDisk(opts.outDir, snapshot, {
      projectSlug: opts.projectSlug,
      includePersonal,
    });
  }

  const local = await openLocalStorage({
    dataDir: opts.dataDir,
    inMemory: opts.inMemory,
  });
  try {
    const snapshot = await loadSnapshotFromDb(local.pool, local.auth, {
      projectSlug: opts.projectSlug,
      includePersonal,
    });
    return writeSnapshotToDisk(opts.outDir, snapshot, {
      projectSlug: opts.projectSlug,
      includePersonal,
    });
  } finally {
    await local.close();
  }
}
