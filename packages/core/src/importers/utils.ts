import { basename, resolve } from "node:path";
import { readdirSync, statSync } from "node:fs";
import {
  LESSON_CONTENT_MAX,
  PROJECT_CONTENT_MAX,
  TITLE_MAX,
  TITLE_MIN,
  chunkContent,
  clampTitle,
  expandChunkedRecords,
  fitLogicalKey,
  mapHeadingToLogicalKey,
  parseInboxEntries,
  parseProfileLessons,
  splitH2Sections,
  toKebabSlug,
} from "../context-import.js";
import type {
  PlannedLesson,
  PlannedProject,
  PlannedProjectContext,
} from "./types.js";

export {
  LESSON_CONTENT_MAX,
  PROJECT_CONTENT_MAX,
  TITLE_MAX,
  TITLE_MIN,
  chunkContent,
  clampTitle,
  expandChunkedRecords,
  fitLogicalKey,
  mapHeadingToLogicalKey,
  parseInboxEntries,
  parseProfileLessons,
  splitH2Sections,
  toKebabSlug,
};

export const IGNORED_DIR_NAMES = new Set([
  ".git",
  "node_modules",
  "dist",
  ".next",
  "coverage",
  ".turbo",
  "__pycache__",
  "supabase",
]);

/** Normalize any string into a valid ProjectSlugSchema token (1–64 chars). */
export function toProjectSlug(raw: string): string {
  const kebab = toKebabSlug(raw)
    .replace(/^[^a-z0-9]+/, "")
    .slice(0, 64)
    .replace(/-+$/, "");
  if (!kebab || kebab === "untitled") {
    return "imported-project";
  }
  return kebab;
}

/** Normalize raw tag strings into valid deduped TagsListSchema tokens (max 10). */
export function toValidTags(
  raw: Array<string | undefined | null>,
  fallback: string[] = ["imported"],
): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    if (!item) continue;
    const slug = toKebabSlug(item).slice(0, 64).replace(/-+$/, "");
    if (!slug || slug === "untitled") continue;
    if (!/^[a-z0-9-]+$/.test(slug)) continue;
    if (seen.has(slug)) continue;
    seen.add(slug);
    out.push(slug);
    if (out.length === 10) break;
  }
  if (out.length === 0) {
    return fallback.slice(0, 10);
  }
  return out;
}

export interface ParsedFrontmatter {
  attributes: Record<string, string | boolean | string[]>;
  body: string;
}

function unquoteYaml(raw: string): string {
  const t = raw.trim();
  if (
    (t.startsWith('"') && t.endsWith('"') && t.length >= 2) ||
    (t.startsWith("'") && t.endsWith("'") && t.length >= 2)
  ) {
    return t.slice(1, -1);
  }
  return t;
}

/** Lightweight zero-dependency YAML frontmatter parser. */
export function parseFrontmatter(md: string): ParsedFrontmatter {
  const normalized = md.replace(/\r\n/g, "\n");
  if (!normalized.startsWith("---\n")) {
    return { attributes: {}, body: normalized };
  }
  const endIdx = normalized.indexOf("\n---", 4);
  if (endIdx === -1) {
    return { attributes: {}, body: normalized };
  }
  const afterClose = endIdx + 4;
  if (
    afterClose < normalized.length &&
    normalized[afterClose] !== "\n"
  ) {
    return { attributes: {}, body: normalized };
  }

  const rawHeader = normalized.slice(4, endIdx);
  const body =
    afterClose < normalized.length
      ? normalized.slice(afterClose + 1)
      : "";

  const attributes: Record<string, string | boolean | string[]> = {};
  const lines = rawHeader.split("\n");
  let activeListKey: string | null = null;

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;

    const listMatch = /^-\s+(.*)$/.exec(trimmed);
    if (listMatch && activeListKey) {
      const existing = attributes[activeListKey];
      const item = unquoteYaml(listMatch[1] ?? "");
      if (Array.isArray(existing)) {
        existing.push(item);
      } else {
        attributes[activeListKey] = [item];
      }
      continue;
    }

    const kvMatch = /^([A-Za-z0-9_-]+)\s*:\s*(.*)$/.exec(line);
    if (!kvMatch) {
      activeListKey = null;
      continue;
    }
    const key = kvMatch[1]!.trim();
    const rawVal = (kvMatch[2] ?? "").trim();

    if (rawVal === "") {
      attributes[key] = [];
      activeListKey = key;
      continue;
    }

    activeListKey = null;
    if (rawVal.startsWith("[") && rawVal.endsWith("]")) {
      const inner = rawVal.slice(1, -1).trim();
      attributes[key] = inner
        ? inner
            .split(",")
            .map((part) => unquoteYaml(part))
            .filter(Boolean)
        : [];
    } else if (rawVal.toLowerCase() === "true") {
      attributes[key] = true;
    } else if (rawVal.toLowerCase() === "false") {
      attributes[key] = false;
    } else {
      attributes[key] = unquoteYaml(rawVal);
    }
  }

  return { attributes, body };
}

/** Extract frontmatter tags as a string array (handles array or comma-separated string). */
export function frontmatterTags(
  attrs: Record<string, string | boolean | string[]>,
): string[] {
  const raw = attrs["tags"];
  if (Array.isArray(raw)) return raw;
  if (typeof raw === "string") {
    return raw
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
  }
  return [];
}

/** Extract string attribute from parsed frontmatter. */
export function frontmatterString(
  attrs: Record<string, string | boolean | string[]>,
  key: string,
): string | undefined {
  const val = attrs[key];
  if (typeof val === "string") {
    const trimmed = val.trim();
    return trimmed || undefined;
  }
  return undefined;
}

/** Split oversized lesson content (>4000 chars) on paragraph/line boundaries. */
export function expandChunkedLessons(
  base: Omit<PlannedLesson, "content" | "title"> & {
    title: string;
    content: string;
  },
): PlannedLesson[] {
  const parts = chunkContent(base.content, LESSON_CONTENT_MAX);
  if (parts.length === 1) {
    return [
      {
        ...base,
        title: clampTitle(base.title),
        content: parts[0]!,
      },
    ];
  }
  return parts.map((content, idx) => ({
    ...base,
    title: clampTitle(`${base.title} (part ${idx + 1})`),
    content,
  }));
}

export function extractH1Title(md: string): string | null {
  const m = /^#\s+(.+)$/m.exec(md);
  return m?.[1]?.trim() || null;
}

export function humanizeSlug(slug: string): string {
  return slug
    .split("-")
    .filter(Boolean)
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
    .join(" ");
}

export function inferProjectFromPath(
  sourcePath: string,
  overrideSlug?: string,
  overrideName?: string,
): PlannedProject {
  const abs = resolve(sourcePath);
  const st = statSync(abs);
  const rawName = st.isFile()
    ? basename(abs).replace(/\.[^.]+$/, "")
    : basename(abs);
  const slug = overrideSlug
    ? toProjectSlug(overrideSlug)
    : toProjectSlug(rawName);
  const name = clampTitle(
    overrideName ?? (overrideSlug ? humanizeSlug(slug) : humanizeSlug(toKebabSlug(rawName))),
    slug,
  );
  return { slug, name };
}

/** Ensure unique (project_slug, key) pairs by appending -2, -3, ... on collision. */
export function dedupePlannedContexts(
  items: PlannedProjectContext[],
): PlannedProjectContext[] {
  const used = new Set<string>();
  return items.map((item) => {
    let key = fitLogicalKey(item.key);
    const idFor = (k: string) => `${item.project_slug}::${k}`;
    if (!used.has(idFor(key))) {
      used.add(idFor(key));
      return { ...item, key };
    }
    let counter = 2;
    while (counter < 1000) {
      const suffix = `-${counter}`;
      const base = key.slice(0, 120 - suffix.length).replace(/\/+$/, "");
      const candidate = fitLogicalKey(`${base}${suffix}`);
      if (!used.has(idFor(candidate))) {
        used.add(idFor(candidate));
        return { ...item, key: candidate };
      }
      counter++;
    }
    return { ...item, key };
  });
}

/** Recursively walk a directory and return matching file paths. */
export function walkFiles(
  rootDir: string,
  opts: {
    includeHiddenDirs?: boolean;
    predicate: (absPath: string, name: string) => boolean;
  },
): string[] {
  const out: string[] = [];
  const visit = (dir: string) => {
    let entries: string[];
    try {
      entries = readdirSync(dir).sort();
    } catch {
      return;
    }
    for (const name of entries) {
      const full = `${dir}/${name}`;
      let st;
      try {
        st = statSync(full);
      } catch {
        continue;
      }
      if (st.isDirectory()) {
        if (IGNORED_DIR_NAMES.has(name)) continue;
        if (!opts.includeHiddenDirs && name.startsWith(".")) continue;
        visit(full);
      } else if (st.isFile() && opts.predicate(full, name)) {
        out.push(full);
      }
    }
  };
  visit(rootDir);
  return out;
}

/** Convert a relative path (without extension) into a valid kebab/slash logical key segment. */
export function relPathToKeySegment(relPath: string): string {
  const normalized = relPath
    .replace(/\\/g, "/")
    .replace(/\.[^.]+$/, "");
  return normalized
    .split("/")
    .map((seg) => toKebabSlug(seg))
    .filter((seg) => seg && seg !== "untitled")
    .join("/");
}
