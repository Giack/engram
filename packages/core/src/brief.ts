import { estimateTokens } from "./hash.js";
import {
  formatResultMeta,
  renderMemoryBody,
  type SupersedesRef,
} from "./trust.js";
import type { CodeRef, Memory, MemoryOrigin, MemoryScope } from "./types.js";

export interface BriefItem {
  id: string;
  scope: MemoryScope;
  title: string;
  content: string;
  tags: string[];
  logical_key: string | null;
  source_agent: string;
  origin: MemoryOrigin;
  updated_at: Date;
  /** Present when this active item replaced an older version. */
  supersedes?: SupersedesRef | null;
  code_refs?: CodeRef[];
  stale_reason?: string | null;
  tokens: number;
  trimmed: boolean;
  /** True when detail=compact replaced the body with a 1-line index entry. */
  indexed?: boolean;
}

/** Project context keys that keep full bodies under detail=compact. */
export const BRIEF_FULL_BODY_KEYS = new Set([
  "status/current",
  "handoff/latest",
]);

export interface BriefResult {
  project: { id: string; slug: string; name: string };
  items: BriefItem[];
  tokens_used: number;
  max_tokens: number;
  dropped: number;
  /** Active workspace/user lessons not included (relevance gate or quotas). */
  omitted_lessons_count: number;
}

export const BRIEF_QUOTAS = {
  projectTokenRatio: 0.65,
  workspaceTokenRatio: 0.2,
  userTokenRatio: 0.15,
  workspaceMaxItems: 5,
  userMaxItems: 3,
} as const;

interface Candidate {
  memory: Memory;
  /** Higher is better. Used within a scope after relevance filtering. */
  score: number;
}

/**
 * Priority order for brief assembly:
 * 1. project context (by logical_key priority, then recency)
 * 2. workspace lessons
 * 3. user lessons
 */
const PROJECT_KEY_PRIORITY: Record<string, number> = {
  "status/current": 100,
  "next-steps": 90,
  "decisions/log": 80,
  links: 70,
  "handoff/latest": 95,
};

function projectPriority(m: Memory): number {
  const keyBoost = m.logical_key
    ? (PROJECT_KEY_PRIORITY[m.logical_key] ?? 50)
    : 50;
  return 1000 + keyBoost;
}

export function tagOverlapCount(lessonTags: string[], relevanceTags: string[]): number {
  if (lessonTags.length === 0 || relevanceTags.length === 0) return 0;
  const set = new Set(relevanceTags);
  let n = 0;
  for (const t of lessonTags) {
    if (set.has(t)) n += 1;
  }
  return n;
}

export function isLessonRelevant(opts: {
  memory: Memory;
  relevanceTags: string[];
  taskHintMatchedIds?: Set<string> | null;
  pathMatchedIds?: Set<string> | null;
}): boolean {
  if (opts.memory.pinned) return true;
  if (tagOverlapCount(opts.memory.tags, opts.relevanceTags) > 0) return true;
  if (opts.taskHintMatchedIds?.has(opts.memory.id)) return true;
  if (opts.pathMatchedIds?.has(opts.memory.id)) return true;
  return false;
}

export function rankProjectCandidates(
  projectMemories: Memory[],
  opts?: { pathMatchedIds?: Set<string> | null },
): Candidate[] {
  return projectMemories
    .map((memory) => ({
      memory,
      score:
        projectPriority(memory) +
        (opts?.pathMatchedIds?.has(memory.id) ? 500 : 0),
    }))
    .sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score;
      return b.memory.updated_at.getTime() - a.memory.updated_at.getTime();
    });
}

/**
 * Recency / usage decay multiplier in [0.7, 1.0].
 * Uses the fresher of `updatedAt` and `lastHitAt` so frequently-used
 * memories stay warm even when not edited.
 */
export function recencyDecayFactor(
  updatedAt: Date,
  lastHitAt: Date | null,
  now: Date = new Date(),
  halfLifeDays = 60,
): number {
  const lastActiveMs = Math.max(
    updatedAt.getTime(),
    lastHitAt ? lastHitAt.getTime() : 0,
  );
  const ageDays = Math.max(0, (now.getTime() - lastActiveMs) / 86_400_000);
  return 0.7 + 0.3 * Math.exp(-Math.LN2 * (ageDays / halfLifeDays));
}

/**
 * Rank lessons: pinned DESC, then decay-weighted relevance score DESC,
 * then updated_at DESC.
 * `relevanceScore` is RRF/ts_rank when task_hint is present, else tag overlap.
 */
export function rankLessonCandidates(
  lessons: Memory[],
  opts: {
    relevanceTags: string[];
    relevanceScores?: Map<string, number>;
    now?: Date;
  },
): Candidate[] {
  const now = opts.now ?? new Date();
  return lessons
    .map((memory) => {
      const overlap = tagOverlapCount(memory.tags, opts.relevanceTags);
      const scored = opts.relevanceScores?.get(memory.id);
      const baseRelevance = scored != null ? scored * 1000 : overlap;
      const decay = recencyDecayFactor(
        memory.updated_at,
        memory.last_hit_at,
        now,
      );
      const score = (memory.pinned ? 1_000_000 : 0) + baseRelevance * decay;
      return { memory, score };
    })
    .sort((a, b) => {
      if (Boolean(b.memory.pinned) !== Boolean(a.memory.pinned)) {
        return Number(b.memory.pinned) - Number(a.memory.pinned);
      }
      if (b.score !== a.score) return b.score - a.score;
      return b.memory.updated_at.getTime() - a.memory.updated_at.getTime();
    });
}

/** @deprecated Prefer rankProjectCandidates + rankLessonCandidates + packBriefWithQuotas. */
export function rankCandidates(
  projectMemories: Memory[],
  workspaceLessons: Memory[],
  userLessons: Memory[],
): Candidate[] {
  const out: Candidate[] = [];
  for (const c of rankProjectCandidates(projectMemories)) {
    out.push(c);
  }
  for (const m of workspaceLessons) {
    out.push({ memory: m, score: 500 });
  }
  for (const m of userLessons) {
    out.push({ memory: m, score: 100 });
  }
  out.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    return b.memory.updated_at.getTime() - a.memory.updated_at.getTime();
  });
  return out;
}

function toItem(
  m: Memory,
  content: string,
  trimmed: boolean,
  supersedes?: SupersedesRef | null,
): BriefItem {
  const body = renderMemoryBody({
    id: m.id,
    content,
    origin: m.origin,
  });
  return {
    id: m.id,
    scope: m.scope,
    title: m.title,
    content: body,
    tags: m.tags,
    logical_key: m.logical_key,
    source_agent: m.source_agent,
    origin: m.origin,
    updated_at: m.updated_at,
    supersedes: supersedes ?? null,
    code_refs: m.code_refs ?? [],
    stale_reason: m.stale_reason ?? null,
    tokens: estimateTokens(`${m.title}\n${body}`),
    trimmed,
  };
}

function packIntoBudget(
  candidates: Candidate[],
  tokenBudget: number,
  maxItems: number,
  supersedesById?: Map<string, SupersedesRef>,
): { items: BriefItem[]; used: number; dropped: number } {
  const items: BriefItem[] = [];
  let used = 0;
  let dropped = 0;

  for (const c of candidates) {
    if (items.length >= maxItems) {
      dropped += 1;
      continue;
    }
    if (tokenBudget <= 0) {
      dropped += 1;
      continue;
    }

    const supersedes = supersedesById?.get(c.memory.id) ?? null;
    const rendered = renderMemoryBody({
      id: c.memory.id,
      content: c.memory.content,
      origin: c.memory.origin,
    });
    const full = `${c.memory.title}\n${rendered}`;
    const tok = estimateTokens(full);
    if (used + tok <= tokenBudget) {
      items.push(toItem(c.memory, c.memory.content, false, supersedes));
      used += tok;
      continue;
    }

    const remaining = tokenBudget - used;
    const titleTok = estimateTokens(c.memory.title);
    if (remaining <= titleTok + 8) {
      dropped += 1;
      continue;
    }

    const contentBudgetChars = Math.max(0, (remaining - titleTok) * 4 - 16);
    if (contentBudgetChars < 24) {
      dropped += 1;
      continue;
    }

    const trimmedContent =
      c.memory.content.length > contentBudgetChars
        ? `${c.memory.content.slice(0, contentBudgetChars).trimEnd()}…`
        : c.memory.content;
    const item = toItem(c.memory, trimmedContent, true, supersedes);
    if (used + item.tokens <= tokenBudget) {
      items.push(item);
      used += item.tokens;
    } else {
      dropped += 1;
    }
  }

  while (items.length > 0 && used > tokenBudget) {
    const last = items.pop()!;
    used -= last.tokens;
    dropped += 1;
  }

  return { items, used, dropped };
}

/**
 * Pack with Phase 2.5 quotas:
 * - workspace: max 5 items / 20% tokens
 * - user: max 3 items / 15% tokens
 * - project: priority; gets 65% reserved share plus any unused lesson budget
 */
export function packBriefWithQuotas(
  project: { id: string; slug: string; name: string },
  projectCandidates: Candidate[],
  workspaceCandidates: Candidate[],
  userCandidates: Candidate[],
  maxTokens: number,
  omittedLessonsCount: number,
  supersedesById?: Map<string, SupersedesRef>,
): BriefResult {
  const wsBudget = Math.floor(maxTokens * BRIEF_QUOTAS.workspaceTokenRatio);
  const userBudget = Math.floor(maxTokens * BRIEF_QUOTAS.userTokenRatio);

  const wsPacked = packIntoBudget(
    workspaceCandidates,
    wsBudget,
    BRIEF_QUOTAS.workspaceMaxItems,
    supersedesById,
  );
  const userPacked = packIntoBudget(
    userCandidates,
    userBudget,
    BRIEF_QUOTAS.userMaxItems,
    supersedesById,
  );

  // Unused lesson budget flows to project rather than being wasted.
  const projectBudget = Math.max(
    0,
    maxTokens - wsPacked.used - userPacked.used,
  );
  const projectPacked = packIntoBudget(
    projectCandidates,
    projectBudget,
    Number.POSITIVE_INFINITY,
    supersedesById,
  );

  const items = [
    ...projectPacked.items,
    ...wsPacked.items,
    ...userPacked.items,
  ];
  const used = projectPacked.used + wsPacked.used + userPacked.used;
  const dropped =
    projectPacked.dropped + wsPacked.dropped + userPacked.dropped;

  return {
    project,
    items,
    tokens_used: used,
    max_tokens: maxTokens,
    dropped,
    omitted_lessons_count: omittedLessonsCount,
  };
}

/**
 * Legacy packer (no per-scope quotas). Kept for unit-test compatibility.
 * Prefer packBriefWithQuotas.
 */
export function packBrief(
  project: { id: string; slug: string; name: string },
  candidates: Candidate[],
  maxTokens: number,
  omittedLessonsCount = 0,
): BriefResult {
  const packed = packIntoBudget(
    candidates,
    maxTokens,
    Number.POSITIVE_INFINITY,
  );
  return {
    project,
    items: packed.items,
    tokens_used: packed.used,
    max_tokens: maxTokens,
    dropped: packed.dropped,
    omitted_lessons_count: omittedLessonsCount,
  };
}

export function isBriefFullBodyItem(item: BriefItem): boolean {
  return (
    item.scope === "project" &&
    item.logical_key != null &&
    BRIEF_FULL_BODY_KEYS.has(item.logical_key)
  );
}

/** One-line index entry for progressive disclosure. */
export function briefIndexLine(item: BriefItem): string {
  const key = item.logical_key ?? item.scope;
  // Tags stay in JSON / full detail; compact provenance keeps brief Δ under 10%.
  const meta = formatResultMeta({
    sourceAgent: item.source_agent,
    updatedAt: item.updated_at,
    origin: item.origin,
    supersedes: item.supersedes,
    compact: true,
  });
  return `- [${item.id}] ${key}: ${item.title} · ${meta}`;
}

/**
 * Apply progressive disclosure. compact keeps full bodies only for
 * status/current + handoff/latest; other selected items become 1-line indexes.
 */
export function applyBriefDetail(
  brief: BriefResult,
  detail: "compact" | "full",
): BriefResult {
  if (detail === "full") {
    return brief;
  }

  const items = brief.items.map((item) => {
    if (isBriefFullBodyItem(item)) {
      return item;
    }
    const content = briefIndexLine(item);
    return {
      ...item,
      content,
      trimmed: true,
      indexed: true,
      tokens: estimateTokens(content),
    };
  });

  return {
    ...brief,
    items,
    tokens_used: items.reduce((sum, i) => sum + i.tokens, 0),
  };
}

/** Compact Markdown encoding of a brief (eliminates JSON envelope tax). */
export function formatBriefMarkdown(brief: BriefResult): string {
  const lines: string[] = [
    `# ${brief.project.slug} — ${brief.project.name}`,
    `tokens=${brief.tokens_used}/${brief.max_tokens} omitted=${brief.omitted_lessons_count} dropped=${brief.dropped}`,
    "",
  ];

  for (const item of brief.items) {
    if (item.indexed) {
      lines.push(item.content);
      continue;
    }
    const key = item.logical_key ?? item.scope;
    // Keep brief markdown compact; full readable provenance remains on
    // memory_get Markdown and JSON structured fields.
    const meta = formatResultMeta({
      sourceAgent: item.source_agent,
      updatedAt: item.updated_at,
      origin: item.origin,
      supersedes: item.supersedes,
      compact: true,
    });
    lines.push(`### [${key}] ${item.title} · ${meta}`);
    lines.push("");
    lines.push(item.content);
    lines.push("");
  }

  return lines.join("\n").trimEnd() + "\n";
}
