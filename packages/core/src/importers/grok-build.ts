import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import type {
  AgentImportPlan,
  AgentImporterAdapter,
  PlannedLesson,
  PlannedProject,
  PlannedProjectContext,
  PlanOptions,
} from "./types.js";
import {
  clampTitle,
  dedupePlannedContexts,
  expandChunkedLessons,
  expandChunkedRecords,
  extractH1Title,
  fitLogicalKey,
  frontmatterString,
  frontmatterTags,
  humanizeSlug,
  inferProjectFromPath,
  parseFrontmatter,
  splitH2Sections,
  toKebabSlug,
  toValidTags,
} from "./utils.js";

const SOURCE_AGENT = "import-grok-build";

interface GrokJsonMemory {
  key?: unknown;
  title?: unknown;
  content?: unknown;
  tags?: unknown;
  scope?: unknown;
  pinned?: unknown;
}

function isGlobalGrokDir(absPath: string, overrideSlug?: string): boolean {
  if (overrideSlug) return false;
  const base = basename(absPath).toLowerCase();
  return base === ".grok" || base === "grok";
}

function importMarkdownToContext(
  projectSlug: string,
  keyPrefix: string,
  raw: string,
  sourcePath: string,
  defaultTitle: string,
  tags: string[],
  out: PlannedProjectContext[],
): void {
  const { body } = parseFrontmatter(raw);
  const trimmed = body.trim();
  if (!trimmed) return;
  const sections = splitH2Sections(trimmed);
  const h1 = extractH1Title(trimmed);
  if (sections.length === 0) {
    out.push(
      ...expandChunkedRecords({
        project_slug: projectSlug,
        key: fitLogicalKey(keyPrefix),
        title: clampTitle(h1 ?? defaultTitle),
        content: trimmed,
        tags,
        source_path: sourcePath,
      }),
    );
    return;
  }
  const hasH2 = sections.some((s) => Boolean(s.heading));
  for (const s of sections) {
    const key = s.heading
      ? fitLogicalKey(`${keyPrefix}/${toKebabSlug(s.heading)}`)
      : hasH2
        ? fitLogicalKey(`${keyPrefix}/overview`)
        : fitLogicalKey(keyPrefix);
    out.push(
      ...expandChunkedRecords({
        project_slug: projectSlug,
        key,
        title: clampTitle(s.heading || h1 || defaultTitle),
        content: s.content,
        tags,
        source_path: sourcePath,
      }),
    );
  }
}

function importMarkdownToUserLessons(
  raw: string,
  sourcePath: string,
  defaultTitle: string,
  tags: string[],
  out: PlannedLesson[],
): void {
  const { body } = parseFrontmatter(raw);
  const trimmed = body.trim();
  if (!trimmed) return;
  const sections = splitH2Sections(trimmed);
  const h1 = extractH1Title(trimmed);
  if (sections.length === 0) {
    out.push(
      ...expandChunkedLessons({
        title: clampTitle(h1 ?? defaultTitle),
        content: trimmed,
        tags,
        source_path: sourcePath,
      }),
    );
    return;
  }
  for (const s of sections) {
    out.push(
      ...expandChunkedLessons({
        title: clampTitle(s.heading || h1 || defaultTitle),
        content: s.content,
        tags,
        source_path: sourcePath,
      }),
    );
  }
}

function parseGrokMemoriesJson(
  filePath: string,
  sourcePath: string,
  opts: {
    globalMode: boolean;
    projectSlug: string;
    projectContexts: PlannedProjectContext[];
    workspaceLessons: PlannedLesson[];
    userLessons: PlannedLesson[];
  },
): boolean {
  const raw = readFileSync(filePath, "utf8");
  const parsed = JSON.parse(raw) as unknown;
  const list: GrokJsonMemory[] = Array.isArray(parsed)
    ? (parsed as GrokJsonMemory[])
    : parsed &&
        typeof parsed === "object" &&
        Array.isArray((parsed as { memories?: unknown }).memories)
      ? ((parsed as { memories: GrokJsonMemory[] }).memories)
      : [];

  let addedContext = false;
  list.forEach((entry, idx) => {
    if (!entry || typeof entry !== "object") return;
    const content =
      typeof entry.content === "string" ? entry.content.trim() : "";
    if (!content) return;

    const rawTitle =
      typeof entry.title === "string" && entry.title.trim()
        ? entry.title.trim()
        : `Grok Memory ${idx + 1}`;
    const title = clampTitle(rawTitle);
    const rawTags = Array.isArray(entry.tags)
      ? entry.tags.filter((t): t is string => typeof t === "string")
      : [];
    const tags = toValidTags(["imported", "grok-build", "memory", ...rawTags]);
    const scope =
      typeof entry.scope === "string" ? entry.scope.trim().toLowerCase() : "";
    const pinned = entry.pinned === true;

    if (scope === "user") {
      opts.userLessons.push(
        ...expandChunkedLessons({
          title,
          content,
          tags,
          source_path: sourcePath,
          pinned,
        }),
      );
      return;
    }

    if (scope === "workspace" || (opts.globalMode && scope !== "project")) {
      opts.workspaceLessons.push(
        ...expandChunkedLessons({
          title,
          content,
          tags,
          source_path: sourcePath,
          pinned,
        }),
      );
      return;
    }

    const rawKey =
      typeof entry.key === "string" && entry.key.trim()
        ? toKebabSlug(entry.key)
        : toKebabSlug(rawTitle);
    opts.projectContexts.push(
      ...expandChunkedRecords({
        project_slug: opts.projectSlug,
        key: fitLogicalKey(`grok/memory/${rawKey}`),
        title,
        content,
        tags,
        source_path: sourcePath,
      }),
    );
    addedContext = true;
  });

  return addedContext;
}

function importMemoryMd(
  filePath: string,
  sourcePath: string,
  opts: {
    globalMode: boolean;
    projectSlug: string;
    projectContexts: PlannedProjectContext[];
    workspaceLessons: PlannedLesson[];
    userLessons: PlannedLesson[];
  },
): boolean {
  const raw = readFileSync(filePath, "utf8");
  const { attributes, body } = parseFrontmatter(raw);
  const content = body.trim();
  if (!content) return false;
  const fileSlug = toKebabSlug(basename(filePath, ".md"));
  const title = clampTitle(
    frontmatterString(attributes, "title") ??
      frontmatterString(attributes, "name") ??
      extractH1Title(content) ??
      humanizeSlug(fileSlug),
  );
  const tags = toValidTags([
    "imported",
    "grok-build",
    "memory",
    ...frontmatterTags(attributes),
  ]);
  const scope = (
    frontmatterString(attributes, "scope") ??
    frontmatterString(attributes, "type") ??
    ""
  ).toLowerCase();

  if (scope === "user") {
    opts.userLessons.push(
      ...expandChunkedLessons({ title, content, tags, source_path: sourcePath }),
    );
    return false;
  }
  if (scope === "workspace" || (opts.globalMode && scope !== "project")) {
    opts.workspaceLessons.push(
      ...expandChunkedLessons({ title, content, tags, source_path: sourcePath }),
    );
    return false;
  }
  opts.projectContexts.push(
    ...expandChunkedRecords({
      project_slug: opts.projectSlug,
      key: fitLogicalKey(`grok/memory/${fileSlug}`),
      title,
      content,
      tags,
      source_path: sourcePath,
    }),
  );
  return true;
}

export const grokBuildAdapter: AgentImporterAdapter = {
  name: "grok-build",
  sourceAgent: SOURCE_AGENT,

  plan(opts: PlanOptions): AgentImportPlan {
    const abs = resolve(opts.source);
    if (!existsSync(abs)) {
      throw new Error(`Source not found: ${opts.source}`);
    }

    const projects: PlannedProject[] = [];
    const projectContexts: PlannedProjectContext[] = [];
    const workspaceLessons: PlannedLesson[] = [];
    const userLessons: PlannedLesson[] = [];

    const st = statSync(abs);

    // Case 1: Single file (GROK.md or memories.json)
    if (st.isFile()) {
      const fileName = basename(abs);
      const proj = inferProjectFromPath(
        dirname(abs),
        opts.projectSlug,
        opts.projectName,
      );
      if (fileName.toLowerCase().endsWith(".json")) {
        parseGrokMemoriesJson(abs, fileName, {
          globalMode: false,
          projectSlug: proj.slug,
          projectContexts,
          workspaceLessons,
          userLessons,
        });
      } else {
        importMarkdownToContext(
          proj.slug,
          "grok",
          readFileSync(abs, "utf8"),
          fileName,
          "Grok Build Instructions",
          toValidTags(["imported", "grok-build", "instructions"]),
          projectContexts,
        );
      }
      if (projectContexts.length > 0) projects.push(proj);
      return {
        adapter: "grok-build",
        sourceAgent: SOURCE_AGENT,
        projects,
        projectContexts: dedupePlannedContexts(projectContexts),
        workspaceLessons,
        userLessons,
      };
    }

    const globalMode = isGlobalGrokDir(abs, opts.projectSlug);
    const proj = inferProjectFromPath(abs, opts.projectSlug, opts.projectName);
    const grokConfigDir = globalMode ? abs : join(abs, ".grok");

    // Root GROK.md (repo mode)
    if (!globalMode) {
      const rootGrok = join(abs, "GROK.md");
      if (existsSync(rootGrok) && statSync(rootGrok).isFile()) {
        importMarkdownToContext(
          proj.slug,
          "grok",
          readFileSync(rootGrok, "utf8"),
          "GROK.md",
          "Grok Build Instructions",
          toValidTags(["imported", "grok-build", "instructions"]),
          projectContexts,
        );
      }
    }

    if (existsSync(grokConfigDir) && statSync(grokConfigDir).isDirectory()) {
      const relBase = globalMode ? "" : ".grok/";
      for (const instr of ["GROK.md", "instructions.md"]) {
        const full = join(grokConfigDir, instr);
        if (!existsSync(full) || !statSync(full).isFile()) continue;
        const raw = readFileSync(full, "utf8");
        const tags = toValidTags(["imported", "grok-build", "instructions"]);
        if (globalMode) {
          importMarkdownToUserLessons(
            raw,
            `${relBase}${instr}`,
            `Grok ${instr}`,
            tags,
            userLessons,
          );
        } else {
          importMarkdownToContext(
            proj.slug,
            "grok",
            raw,
            `${relBase}${instr}`,
            `Grok ${instr}`,
            tags,
            projectContexts,
          );
        }
      }

      const rulesDir = join(grokConfigDir, "rules");
      if (existsSync(rulesDir) && statSync(rulesDir).isDirectory()) {
        for (const name of readdirSync(rulesDir).sort()) {
          if (!name.endsWith(".md") || name.startsWith(".")) continue;
          const full = join(rulesDir, name);
          if (!statSync(full).isFile()) continue;
          const ruleSlug = toKebabSlug(basename(name, ".md"));
          const raw = readFileSync(full, "utf8");
          const tags = toValidTags(["imported", "grok-build", "rules"]);
          if (globalMode) {
            importMarkdownToUserLessons(
              raw,
              `${relBase}rules/${name}`,
              humanizeSlug(ruleSlug),
              tags,
              userLessons,
            );
          } else {
            importMarkdownToContext(
              proj.slug,
              `grok/rules/${ruleSlug}`,
              raw,
              `${relBase}rules/${name}`,
              humanizeSlug(ruleSlug),
              tags,
              projectContexts,
            );
          }
        }
      }

      for (const memFolder of ["memories", "memory"]) {
        const dir = join(grokConfigDir, memFolder);
        if (!existsSync(dir) || !statSync(dir).isDirectory()) continue;
        for (const name of readdirSync(dir).sort()) {
          if (!name.endsWith(".md") || name.startsWith(".")) continue;
          const full = join(dir, name);
          if (!statSync(full).isFile()) continue;
          importMemoryMd(full, `${relBase}${memFolder}/${name}`, {
            globalMode,
            projectSlug: proj.slug,
            projectContexts,
            workspaceLessons,
            userLessons,
          });
        }
      }

      const jsonPath = join(grokConfigDir, "memories.json");
      if (existsSync(jsonPath) && statSync(jsonPath).isFile()) {
        parseGrokMemoriesJson(jsonPath, `${relBase}memories.json`, {
          globalMode,
          projectSlug: proj.slug,
          projectContexts,
          workspaceLessons,
          userLessons,
        });
      }
    }

    if (projectContexts.length > 0) projects.push(proj);

    return {
      adapter: "grok-build",
      sourceAgent: SOURCE_AGENT,
      projects,
      projectContexts: dedupePlannedContexts(projectContexts),
      workspaceLessons,
      userLessons,
    };
  },
};
