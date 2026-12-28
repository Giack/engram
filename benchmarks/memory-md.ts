/**
 * Flat MEMORY.md baseline: concatenate all memories into one markdown file
 * (and optional per-project variant), then substring/grep ranking.
 */

import type { BenchmarkMemory, Dataset, EvalQuery, RankedHit } from "./types.js";
import { estimateTokens } from "./metrics.js";

export function formatMemoryBlock(m: BenchmarkMemory): string {
  const scope = m.project_slug
    ? `${m.scope}:${m.project_slug}`
    : m.scope;
  const key = m.logical_key ? ` \`${m.logical_key}\`` : "";
  const tags = m.tags.length ? ` [${m.tags.join(", ")}]` : "";
  const expired = m.expires_at ? ` (expired ${m.expires_at})` : "";
  return [
    `## ${m.title}${key}`,
    `<!-- corpus_id=${m.corpus_id} scope=${scope}${tags}${expired} -->`,
    "",
    m.content,
    "",
  ].join("\n");
}

/** Workspace-wide MEMORY.md — every memory in the dataset (including expired). */
export function buildWorkspaceMemoryMd(dataset: Dataset): string {
  const header = [
    `# MEMORY.md — ${dataset.workspace_name}`,
    "",
    `Tier: ${dataset.tier} · memories: ${dataset.memories.length}`,
    "",
    "Flat concatenation of all workspace/project/user memories for session bootstrap.",
    "",
  ].join("\n");

  const byProject = new Map<string, BenchmarkMemory[]>();
  const shared: BenchmarkMemory[] = [];
  for (const m of dataset.memories) {
    if (m.project_slug) {
      const list = byProject.get(m.project_slug) ?? [];
      list.push(m);
      byProject.set(m.project_slug, list);
    } else {
      shared.push(m);
    }
  }

  const parts: string[] = [header];
  if (shared.length) {
    parts.push(`# Shared (workspace / user)\n`);
    for (const m of shared) parts.push(formatMemoryBlock(m));
  }
  for (const project of dataset.projects) {
    const list = byProject.get(project.slug) ?? [];
    parts.push(`# Project: ${project.name} (\`${project.slug}\`)\n`);
    for (const m of list) parts.push(formatMemoryBlock(m));
  }
  return parts.join("\n");
}

/** Per-project MEMORY.md = shared lessons + that project's context. */
export function buildProjectMemoryMd(
  dataset: Dataset,
  projectSlug: string,
): string {
  const project = dataset.projects.find((p) => p.slug === projectSlug);
  const header = [
    `# MEMORY.md — ${project?.name ?? projectSlug}`,
    "",
    "Per-project variant: shared workspace/user lessons + this project's context.",
    "",
  ].join("\n");

  const parts: string[] = [header];
  for (const m of dataset.memories) {
    if (!m.project_slug || m.project_slug === projectSlug) {
      parts.push(formatMemoryBlock(m));
    }
  }
  return parts.join("\n");
}

export interface MemoryMdIndex {
  workspaceMd: string;
  workspaceTokens: number;
  projectMd: Map<string, string>;
  projectTokens: Map<string, number>;
  /** corpus_id → memory (for hit labeling) */
  byCorpusId: Map<string, BenchmarkMemory>;
}

export function indexMemoryMd(dataset: Dataset): MemoryMdIndex {
  const workspaceMd = buildWorkspaceMemoryMd(dataset);
  const projectMd = new Map<string, string>();
  const projectTokens = new Map<string, number>();
  for (const p of dataset.projects) {
    const md = buildProjectMemoryMd(dataset, p.slug);
    projectMd.set(p.slug, md);
    projectTokens.set(p.slug, estimateTokens(md));
  }
  const byCorpusId = new Map(dataset.memories.map((m) => [m.corpus_id, m]));
  return {
    workspaceMd,
    workspaceTokens: estimateTokens(workspaceMd),
    projectMd,
    projectTokens,
    byCorpusId,
  };
}

/**
 * Naive baseline retrieval: score memories by case-insensitive substring /
 * token overlap against title+content. Expired rows are still in MEMORY.md
 * (honest flat-file behavior) and can match — Engram should win on lifecycle.
 */
export function searchMemoryMd(
  dataset: Dataset,
  query: EvalQuery,
  opts?: { perProject?: boolean },
): { hits: RankedHit[]; tokens: number; document: string } {
  const useProject = opts?.perProject !== false;
  const memories = dataset.memories.filter((m) => {
    if (!useProject) return true;
    return !m.project_slug || m.project_slug === query.project_slug;
  });

  const q = query.query.toLowerCase();
  const qTokens = q.split(/\s+/).filter((t) => t.length >= 2);

  const scored: RankedHit[] = [];
  for (const m of memories) {
    const title = m.title.toLowerCase();
    const body = m.content.toLowerCase();
    const hay = `${title}\n${body}`;
    let score = 0;
    if (title.includes(q)) score += 20;
    if (body.includes(q)) score += 10;
    for (const t of qTokens) {
      if (title.includes(t)) score += 3;
      else if (body.includes(t)) score += 1;
    }
    // Prefer tighter matches when scores tie (shorter doc ≈ more specific).
    if (score > 0) {
      score += Math.max(0, 2 - hay.length / 2000);
      scored.push({
        corpus_id: m.corpus_id,
        title: m.title,
        content: m.content,
        score,
      });
    }
  }
  scored.sort((a, b) => b.score - a.score || a.title.localeCompare(b.title));

  const document = useProject
    ? buildProjectMemoryMd(dataset, query.project_slug)
    : buildWorkspaceMemoryMd(dataset);

  return {
    hits: scored.slice(0, 10),
    tokens: estimateTokens(document),
    document,
  };
}
