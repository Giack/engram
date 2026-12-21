import { estimateTokens } from "./hash.js";
import type { Memory, MemoryScope } from "./types.js";

export interface BriefItem {
  id: string;
  scope: MemoryScope;
  title: string;
  content: string;
  tags: string[];
  logical_key: string | null;
  tokens: number;
  trimmed: boolean;
}

export interface BriefResult {
  project: { id: string; slug: string; name: string };
  items: BriefItem[];
  tokens_used: number;
  max_tokens: number;
  dropped: number;
}

interface Candidate {
  memory: Memory;
  priority: number;
}

/**
 * Priority order for brief assembly:
 * 1. project context (by logical_key priority, then recency)
 * 2. workspace lessons
 * 3. user lessons
 *
 * Lower-priority items are dropped/trimmed first when over budget.
 */
const PROJECT_KEY_PRIORITY: Record<string, number> = {
  "status/current": 100,
  "next-steps": 90,
  "decisions/log": 80,
  links: 70,
};

function projectPriority(m: Memory): number {
  const keyBoost = m.logical_key
    ? (PROJECT_KEY_PRIORITY[m.logical_key] ?? 50)
    : 50;
  return 1000 + keyBoost;
}

export function rankCandidates(
  projectMemories: Memory[],
  workspaceLessons: Memory[],
  userLessons: Memory[],
): Candidate[] {
  const out: Candidate[] = [];
  for (const m of projectMemories) {
    out.push({ memory: m, priority: projectPriority(m) });
  }
  for (const m of workspaceLessons) {
    out.push({ memory: m, priority: 500 });
  }
  for (const m of userLessons) {
    out.push({ memory: m, priority: 100 });
  }
  // Stable: higher priority first; within same priority, newer first.
  out.sort((a, b) => {
    if (b.priority !== a.priority) return b.priority - a.priority;
    return b.memory.updated_at.getTime() - a.memory.updated_at.getTime();
  });
  return out;
}

function toItem(m: Memory, content: string, trimmed: boolean): BriefItem {
  return {
    id: m.id,
    scope: m.scope,
    title: m.title,
    content,
    tags: m.tags,
    logical_key: m.logical_key,
    tokens: estimateTokens(`${m.title}\n${content}`),
    trimmed,
  };
}

/**
 * Pack candidates into a token budget. Always returns valid structured JSON.
 * Drops lower-priority items first; trims content of the last included item
 * if needed to fit.
 */
export function packBrief(
  project: { id: string; slug: string; name: string },
  candidates: Candidate[],
  maxTokens: number,
): BriefResult {
  const items: BriefItem[] = [];
  let used = 0;
  let dropped = 0;

  // Process high → low priority; if we can't fit, drop.
  for (const c of candidates) {
    const full = `${c.memory.title}\n${c.memory.content}`;
    const tok = estimateTokens(full);
    if (used + tok <= maxTokens) {
      items.push(toItem(c.memory, c.memory.content, false));
      used += tok;
      continue;
    }

    const remaining = maxTokens - used;
    // Need room for title + some content; if too tight, drop.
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
    const item = toItem(c.memory, trimmedContent, true);
    if (used + item.tokens <= maxTokens) {
      items.push(item);
      used += item.tokens;
    } else {
      dropped += 1;
    }
  }

  // Final safety: if somehow over (shouldn't happen), drop from end.
  while (items.length > 0 && used > maxTokens) {
    const last = items.pop()!;
    used -= last.tokens;
    dropped += 1;
  }

  return {
    project,
    items,
    tokens_used: used,
    max_tokens: maxTokens,
    dropped,
  };
}
