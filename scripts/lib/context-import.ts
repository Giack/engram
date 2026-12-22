/**
 * Pure planning + apply helpers for Markdown context tree → Engram import.
 */
import { readdirSync, readFileSync, existsSync, statSync } from "node:fs";
import { basename, join, relative } from "node:path";
import type { Pool } from "pg";
import {
  LogicalKeySchema,
  SaveLessonInputSchema,
  SavePersonalLessonInputSchema,
  UpsertProjectContextInputSchema,
  memoryOps,
  withTenantTx,
  type AuthContext,
  type SaveLessonInput,
  type SavePersonalLessonInput,
  type UpsertProjectContextInput,
} from "@engram/core";

export const SOURCE_AGENT = "import-context";
export const PROJECT_CONTENT_MAX = 8000;
export const LESSON_CONTENT_MAX = 4000;
export const TITLE_MAX = 140;
export const TITLE_MIN = 3;

const HEADING_KEY_MAP: Record<string, string> = {
  stato: "status/current",
  status: "status/current",
  decisioni: "decisions/log",
  decisions: "decisions/log",
  "prossimi-passi": "next-steps",
  "next-steps": "next-steps",
  next: "next-steps",
  link: "links",
  links: "links",
  architettura: "arch/overview",
  architecture: "arch/overview",
};

export interface MdSection {
  /** Raw heading text without leading ## / # ; empty string for pre-H2 intro. */
  heading: string;
  content: string;
}

export interface PlannedProjectContext {
  project_slug: string;
  key: string;
  title: string;
  content: string;
  tags: string[];
  source_path: string;
}

export interface PlannedLesson {
  title: string;
  content: string;
  tags: string[];
  source_path: string;
}

export interface ImportPlan {
  projects: Array<{ slug: string; name: string }>;
  projectContexts: PlannedProjectContext[];
  workspaceLessons: PlannedLesson[];
  userLessons: PlannedLesson[];
}

export interface ImportApplyResult {
  projectsEnsured: string[];
  context: Array<{
    key: string;
    project_slug: string;
    created: boolean;
    revised: boolean;
  }>;
  workspaceLessons: Array<{ title: string; deduped: boolean }>;
  userLessons: Array<{ title: string; deduped: boolean }>;
}

/** Strip accents and produce a kebab-case token. */
export function toKebabSlug(raw: string): string {
  const slug = raw
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return slug || "untitled";
}

/** Clamp a title into the Zod title window [3, 140]. */
export function clampTitle(raw: string, fallback = "Imported"): string {
  let t = raw.replace(/\s+/g, " ").trim();
  if (t.length < TITLE_MIN) t = fallback;
  if (t.length > TITLE_MAX) t = `${t.slice(0, TITLE_MAX - 1).trimEnd()}…`;
  if (t.length < TITLE_MIN) t = fallback.padEnd(TITLE_MIN, ".");
  return t;
}

/**
 * Map an H2 heading to a canonical logical key segment.
 * Known IT/EN headings map to stable keys; others become kebab-case.
 */
export function mapHeadingToLogicalKey(
  heading: string,
  opts: { prefix?: string; customNamespace?: string } = {},
): string {
  const kebab = toKebabSlug(heading);
  const mapped = HEADING_KEY_MAP[kebab];
  let key: string;
  if (mapped) {
    key = mapped;
  } else if (opts.customNamespace) {
    key = `${opts.customNamespace}/${kebab}`;
  } else {
    key = kebab;
  }
  if (opts.prefix) {
    key = `${opts.prefix}/${key}`;
  }
  return fitLogicalKey(key);
}

export function fitLogicalKey(key: string): string {
  let k = key.replace(/\/+/g, "/").replace(/^\/|\/$/g, "");
  if (k.length > 120) k = k.slice(0, 120).replace(/\/+$/, "");
  const parsed = LogicalKeySchema.safeParse(k);
  if (!parsed.success) {
    // Last-resort sanitize
    k = toKebabSlug(k).slice(0, 120) || "notes/untitled";
  }
  return k;
}

/** Split markdown on `## ` headings; preserve non-empty intro as heading "". */
export function splitH2Sections(md: string): MdSection[] {
  const lines = md.replace(/\r\n/g, "\n").split("\n");
  const sections: MdSection[] = [];
  let heading = "";
  let buf: string[] = [];
  let seenH2 = false;

  const flush = () => {
    const content = buf.join("\n").trim();
    buf = [];
    if (!content) return;
    sections.push({ heading, content });
  };

  for (const line of lines) {
    const m = /^##\s+(.+)$/.exec(line);
    if (m) {
      flush();
      seenH2 = true;
      heading = m[1]!.trim();
    } else {
      // Drop a lone H1 from the intro buffer (title lives in the filename/H1).
      if (!seenH2 && /^#\s+/.test(line) && buf.length === 0) {
        continue;
      }
      buf.push(line);
    }
  }
  flush();
  return sections;
}

/**
 * Deterministically chunk content to maxLen on paragraph, then line boundaries.
 * Returns a single-element array when no split is needed.
 */
export function chunkContent(content: string, maxLen = PROJECT_CONTENT_MAX): string[] {
  const trimmed = content.trim();
  if (trimmed.length <= maxLen) return [trimmed];

  const chunks: string[] = [];
  let remaining = trimmed;

  while (remaining.length > maxLen) {
    const window = remaining.slice(0, maxLen);
    let cut = window.lastIndexOf("\n\n");
    if (cut < maxLen * 0.4) {
      cut = window.lastIndexOf("\n");
    }
    if (cut < maxLen * 0.4) {
      cut = maxLen;
    }
    const part = remaining.slice(0, cut).trimEnd();
    if (part) chunks.push(part);
    remaining = remaining.slice(cut).replace(/^\n+/, "").trimStart();
  }
  if (remaining) chunks.push(remaining);
  return chunks.length ? chunks : [trimmed.slice(0, maxLen)];
}

export function expandChunkedRecords(
  base: Omit<PlannedProjectContext, "content" | "key" | "title"> & {
    key: string;
    title: string;
    content: string;
  },
): PlannedProjectContext[] {
  const parts = chunkContent(base.content, PROJECT_CONTENT_MAX);
  if (parts.length === 1) {
    return [
      {
        ...base,
        key: fitLogicalKey(base.key),
        title: clampTitle(base.title),
        content: parts[0]!,
      },
    ];
  }
  return parts.map((content, i) => {
    const n = i + 1;
    return {
      ...base,
      key: fitLogicalKey(`${base.key}/part-${n}`),
      title: clampTitle(`${base.title} (part ${n})`),
      content,
    };
  });
}

/** Parse inbox dated bullets (supports multi-line continuations). */
export function parseInboxEntries(md: string): Array<{
  date: string;
  author: string | null;
  note: string;
  title: string;
  content: string;
  tags: string[];
}> {
  const lines = md.replace(/\r\n/g, "\n").split("\n");
  const entries: Array<{
    date: string;
    author: string | null;
    note: string;
  }> = [];
  let current: { date: string; author: string | null; note: string } | null =
    null;

  const bulletRe =
    /^- (\d{4}-\d{2}-\d{2})(?: \[([^\]]+)\])?\s+(.*)$/;

  for (const line of lines) {
    const m = bulletRe.exec(line);
    if (m) {
      if (current) entries.push(current);
      current = {
        date: m[1]!,
        author: m[2]?.trim() || null,
        note: m[3] ?? "",
      };
    } else if (current && line.trim() !== "" && !line.startsWith("#")) {
      // Continuation (indented or plain prose under the bullet)
      current.note = `${current.note}\n${line}`.trimEnd();
    }
  }
  if (current) entries.push(current);

  return entries.map((e) => {
    const authorTag =
      e.author && /^[a-z0-9-]+$/.test(e.author) ? e.author : null;
    const tags = authorTag ? ["inbox", authorTag] : ["inbox"];
    const titleCore = e.author
      ? `${e.date} [${e.author}] ${e.note}`
      : `${e.date} ${e.note}`;
    const content = e.note.trim();
    return {
      ...e,
      title: clampTitle(titleCore, `Inbox ${e.date}`),
      content:
        content.length <= LESSON_CONTENT_MAX
          ? content
          : `${content.slice(0, LESSON_CONTENT_MAX - 1).trimEnd()}…`,
      tags,
    };
  });
}

export function parseProfileLessons(md: string): PlannedLesson[] {
  const sections = splitH2Sections(md);
  const lessons: PlannedLesson[] = [];
  for (const section of sections) {
    const heading = section.heading || "overview";
    const slug = toKebabSlug(heading);
    lessons.push({
      title: clampTitle(heading === "overview" ? "Profilo" : heading),
      content:
        section.content.length <= LESSON_CONTENT_MAX
          ? section.content
          : `${section.content.slice(0, LESSON_CONTENT_MAX - 1).trimEnd()}…`,
      tags: ["profile", slug].filter((t) => /^[a-z0-9-]+$/.test(t)),
      source_path: "profile.md",
    });
  }
  return lessons;
}

function extractH1Title(md: string): string | null {
  const m = /^#\s+(.+)$/m.exec(md);
  return m?.[1]?.trim() || null;
}

function humanizeSlug(slug: string): string {
  return slug
    .split("-")
    .filter(Boolean)
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
    .join(" ");
}

function shouldIgnoreName(name: string): boolean {
  if (name === "README.md" || name === "readme.md") return true;
  if (name === "supabase") return true;
  if (name.startsWith(".")) return true;
  return false;
}

export interface DiscoveredProject {
  slug: string;
  rootMdPath: string | null;
  rootMd: string | null;
  docs: Array<{ docSlug: string; path: string; md: string }>;
}

/** Walk a Markdown context tree and discover projects + nested docs. */
export function discoverContextTree(sourceDir: string): {
  projects: DiscoveredProject[];
  profileMd: string | null;
  inboxMd: string | null;
} {
  const projectsDir = join(sourceDir, "projects");
  const bySlug = new Map<string, DiscoveredProject>();

  const ensure = (slug: string): DiscoveredProject => {
    let p = bySlug.get(slug);
    if (!p) {
      p = { slug, rootMdPath: null, rootMd: null, docs: [] };
      bySlug.set(slug, p);
    }
    return p;
  };

  if (existsSync(projectsDir) && statSync(projectsDir).isDirectory()) {
    for (const name of readdirSync(projectsDir)) {
      if (shouldIgnoreName(name)) continue;
      const full = join(projectsDir, name);
      const st = statSync(full);
      if (st.isFile() && name.endsWith(".md")) {
        const slug = basename(name, ".md");
        const p = ensure(slug);
        p.rootMdPath = relative(sourceDir, full);
        p.rootMd = readFileSync(full, "utf8");
      } else if (st.isDirectory()) {
        const slug = name;
        const p = ensure(slug);
        for (const docName of readdirSync(full)) {
          if (shouldIgnoreName(docName)) continue;
          if (!docName.endsWith(".md")) continue;
          const docPath = join(full, docName);
          if (!statSync(docPath).isFile()) continue;
          p.docs.push({
            docSlug: basename(docName, ".md"),
            path: relative(sourceDir, docPath),
            md: readFileSync(docPath, "utf8"),
          });
        }
      }
    }
  }

  const profilePath = join(sourceDir, "profile.md");
  const inboxPath = join(sourceDir, "inbox.md");

  return {
    projects: [...bySlug.values()].sort((a, b) => a.slug.localeCompare(b.slug)),
    profileMd: existsSync(profilePath)
      ? readFileSync(profilePath, "utf8")
      : null,
    inboxMd: existsSync(inboxPath) ? readFileSync(inboxPath, "utf8") : null,
  };
}

function planProjectRootContexts(
  project: DiscoveredProject,
): PlannedProjectContext[] {
  if (!project.rootMd || !project.rootMdPath) return [];
  const sections = splitH2Sections(project.rootMd);
  const out: PlannedProjectContext[] = [];
  const h1 = extractH1Title(project.rootMd);

  for (const section of sections) {
    let key: string;
    let title: string;
    if (!section.heading) {
      key = "overview";
      title = h1 ?? humanizeSlug(project.slug);
    } else {
      // Known IT/EN headings → canonical keys; others → notes/<kebab>
      key = mapHeadingToLogicalKey(section.heading, {
        customNamespace: "notes",
      });
      title = section.heading;
    }
    out.push(
      ...expandChunkedRecords({
        project_slug: project.slug,
        key,
        title,
        content: section.content,
        tags: ["imported", "markdown"],
        source_path: project.rootMdPath,
      }),
    );
  }
  return out;
}

function planProjectDocContexts(
  project: DiscoveredProject,
): PlannedProjectContext[] {
  const out: PlannedProjectContext[] = [];
  for (const doc of project.docs) {
    const sections = splitH2Sections(doc.md);
    const h1 = extractH1Title(doc.md);
    const prefix = `docs/${toKebabSlug(doc.docSlug)}`;

    if (sections.length === 0) {
      out.push(
        ...expandChunkedRecords({
          project_slug: project.slug,
          key: prefix,
          title: h1 ?? doc.docSlug,
          content: doc.md.trim(),
          tags: ["imported", "markdown", "docs"],
          source_path: doc.path,
        }),
      );
      continue;
    }

    const hasH2 = sections.some((s) => s.heading);
    for (const section of sections) {
      let key: string;
      let title: string;
      if (!section.heading) {
        key = hasH2 ? `${prefix}/overview` : prefix;
        title = h1 ?? doc.docSlug;
      } else {
        const kebab = toKebabSlug(section.heading);
        const mapped = HEADING_KEY_MAP[kebab];
        key = mapped ? `${prefix}/${mapped}` : `${prefix}/${kebab}`;
        title = section.heading;
      }
      out.push(
        ...expandChunkedRecords({
          project_slug: project.slug,
          key,
          title,
          content: section.content,
          tags: ["imported", "markdown", "docs"],
          source_path: doc.path,
        }),
      );
    }
  }
  return out;
}

/** Build a full import plan from a Markdown context directory. */
export function planImport(sourceDir: string): ImportPlan {
  if (!existsSync(sourceDir) || !statSync(sourceDir).isDirectory()) {
    throw new Error(`Source not found or not a directory: ${sourceDir}`);
  }

  const discovered = discoverContextTree(sourceDir);
  const projectContexts: PlannedProjectContext[] = [];
  const projects: Array<{ slug: string; name: string }> = [];

  for (const project of discovered.projects) {
    const name =
      (project.rootMd && extractH1Title(project.rootMd)) ||
      (project.docs[0] && extractH1Title(project.docs[0].md)) ||
      humanizeSlug(project.slug);
    projects.push({ slug: project.slug, name: clampTitle(name, project.slug) });
    projectContexts.push(...planProjectRootContexts(project));
    projectContexts.push(...planProjectDocContexts(project));
  }

  const userLessons = discovered.profileMd
    ? parseProfileLessons(discovered.profileMd)
    : [];

  const workspaceLessons: PlannedLesson[] = discovered.inboxMd
    ? parseInboxEntries(discovered.inboxMd).map((e) => ({
        title: e.title,
        content: e.content,
        tags: e.tags,
        source_path: "inbox.md",
      }))
    : [];

  return { projects, projectContexts, workspaceLessons, userLessons };
}

export interface ValidationIssue {
  kind: "project_context" | "workspace_lesson" | "user_lesson";
  index: number;
  message: string;
}

/** Validate every planned payload against @engram/core Zod schemas. */
export function validateImportPlan(plan: ImportPlan): ValidationIssue[] {
  const issues: ValidationIssue[] = [];

  plan.projectContexts.forEach((item, index) => {
    const payload: UpsertProjectContextInput = {
      project_slug: item.project_slug,
      key: item.key,
      title: item.title,
      content: item.content,
      tags: item.tags,
      source_agent: SOURCE_AGENT,
    };
    const r = UpsertProjectContextInputSchema.safeParse(payload);
    if (!r.success) {
      issues.push({
        kind: "project_context",
        index,
        message: r.error.issues
          .map((i) => `${i.path.join(".")}: ${i.message}`)
          .join("; "),
      });
    }
  });

  plan.workspaceLessons.forEach((item, index) => {
    const payload: SaveLessonInput = {
      title: item.title,
      content: item.content,
      tags: item.tags,
      source_agent: SOURCE_AGENT,
    };
    const r = SaveLessonInputSchema.safeParse(payload);
    if (!r.success) {
      issues.push({
        kind: "workspace_lesson",
        index,
        message: r.error.issues
          .map((i) => `${i.path.join(".")}: ${i.message}`)
          .join("; "),
      });
    }
  });

  plan.userLessons.forEach((item, index) => {
    const payload: SavePersonalLessonInput = {
      title: item.title,
      content: item.content,
      tags: item.tags,
      source_agent: SOURCE_AGENT,
    };
    const r = SavePersonalLessonInputSchema.safeParse(payload);
    if (!r.success) {
      issues.push({
        kind: "user_lesson",
        index,
        message: r.error.issues
          .map((i) => `${i.path.join(".")}: ${i.message}`)
          .join("; "),
      });
    }
  });

  return issues;
}

export function formatDryRun(plan: ImportPlan): string {
  const lines: string[] = [];
  lines.push(`Projects discovered: ${plan.projects.length}`);
  for (const p of plan.projects) {
    const n = plan.projectContexts.filter((c) => c.project_slug === p.slug)
      .length;
    lines.push(`  - ${p.slug} (${p.name}) → ${n} context item(s)`);
  }
  lines.push(`Project context items: ${plan.projectContexts.length}`);
  for (const c of plan.projectContexts) {
    lines.push(
      `  - ${c.project_slug} / ${c.key} (${c.content.length} chars) ← ${c.source_path}`,
    );
  }
  lines.push(`Workspace lessons (inbox): ${plan.workspaceLessons.length}`);
  lines.push(`User lessons (profile): ${plan.userLessons.length}`);
  const issues = validateImportPlan(plan);
  if (issues.length) {
    lines.push(`Validation: FAILED (${issues.length} issue(s))`);
    for (const issue of issues) {
      lines.push(`  ! [${issue.kind}#${issue.index}] ${issue.message}`);
    }
  } else {
    lines.push("Validation: OK (all payloads match @engram/core Zod schemas)");
  }
  return lines.join("\n");
}

async function ensureProject(
  pool: Pool,
  auth: AuthContext,
  slug: string,
  name: string,
): Promise<void> {
  await withTenantTx(pool, auth, async (client) => {
    await client.query(
      `INSERT INTO projects (workspace_id, slug, name)
       VALUES ($1, $2, $3)
       ON CONFLICT (workspace_id, slug) DO NOTHING`,
      [auth.workspaceId, slug, name],
    );
  });
}

/** Apply a validated plan against Neon/Postgres via @engram/core ops. */
export async function applyImport(
  pool: Pool,
  auth: AuthContext,
  plan: ImportPlan,
): Promise<ImportApplyResult> {
  const issues = validateImportPlan(plan);
  if (issues.length) {
    throw new Error(
      `Import plan failed schema validation:\n` +
        issues.map((i) => `[${i.kind}#${i.index}] ${i.message}`).join("\n"),
    );
  }

  const result: ImportApplyResult = {
    projectsEnsured: [],
    context: [],
    workspaceLessons: [],
    userLessons: [],
  };

  for (const project of plan.projects) {
    await ensureProject(pool, auth, project.slug, project.name);
    result.projectsEnsured.push(project.slug);
  }

  for (const item of plan.projectContexts) {
    const upserted = await memoryOps.upsertContext(pool, auth, {
      project_slug: item.project_slug,
      key: item.key,
      title: item.title,
      content: item.content,
      tags: item.tags,
      source_agent: SOURCE_AGENT,
    });
    result.context.push({
      key: item.key,
      project_slug: item.project_slug,
      created: upserted.created,
      revised: upserted.revised,
    });
  }

  for (const lesson of plan.workspaceLessons) {
    const saved = await memoryOps.saveLesson(pool, auth, {
      title: lesson.title,
      content: lesson.content,
      tags: lesson.tags,
      source_agent: SOURCE_AGENT,
    });
    result.workspaceLessons.push({
      title: lesson.title,
      deduped: saved.deduped,
    });
  }

  for (const lesson of plan.userLessons) {
    const saved = await memoryOps.savePersonalLesson(pool, auth, {
      title: lesson.title,
      content: lesson.content,
      tags: lesson.tags,
      source_agent: SOURCE_AGENT,
    });
    result.userLessons.push({
      title: lesson.title,
      deduped: saved.deduped,
    });
  }

  return result;
}
