import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { basename, dirname, join, relative, resolve } from "node:path";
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
  relPathToKeySegment,
  splitH2Sections,
  toKebabSlug,
  toValidTags,
  walkFiles,
} from "./utils.js";

const SOURCE_AGENT = "import-codex";

function isGlobalCodexDir(absPath: string, overrideSlug?: string): boolean {
  if (overrideSlug) return false;
  const base = basename(absPath).toLowerCase();
  return base === ".codex" || base === "codex";
}

function importSectionsAsUserLessons(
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

function importSectionsAsContext(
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

function importMemoryFile(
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
  const extraTags = frontmatterTags(attributes);
  const scope = (
    frontmatterString(attributes, "scope") ??
    frontmatterString(attributes, "type") ??
    ""
  ).toLowerCase();

  if (scope === "user") {
    opts.userLessons.push(
      ...expandChunkedLessons({
        title,
        content,
        tags: toValidTags(["imported", "codex", "memory", ...extraTags]),
        source_path: sourcePath,
      }),
    );
    return false;
  }

  if (scope === "workspace" || (opts.globalMode && scope !== "project")) {
    opts.workspaceLessons.push(
      ...expandChunkedLessons({
        title,
        content,
        tags: toValidTags(["imported", "codex", "memory", ...extraTags]),
        source_path: sourcePath,
      }),
    );
    return false;
  }

  opts.projectContexts.push(
    ...expandChunkedRecords({
      project_slug: opts.projectSlug,
      key: fitLogicalKey(`codex/memory/${fileSlug}`),
      title,
      content,
      tags: toValidTags(["imported", "codex", "memory", ...extraTags]),
      source_path: sourcePath,
    }),
  );
  return true;
}

export const codexAdapter: AgentImporterAdapter = {
  name: "codex",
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

    // Case 1: Single file
    if (st.isFile()) {
      const fileName = basename(abs);
      const proj = inferProjectFromPath(
        dirname(abs),
        opts.projectSlug,
        opts.projectName,
      );
      const raw = readFileSync(abs, "utf8");
      const keyPrefix =
        fileName.toLowerCase() === "agents.override.md"
          ? "codex/override"
          : "codex/agents";
      importSectionsAsContext(
        proj.slug,
        keyPrefix,
        raw,
        fileName,
        fileName,
        toValidTags(["imported", "codex"]),
        projectContexts,
      );
      if (projectContexts.length > 0) projects.push(proj);
      return {
        adapter: "codex",
        sourceAgent: SOURCE_AGENT,
        projects,
        projectContexts: dedupePlannedContexts(projectContexts),
        workspaceLessons,
        userLessons,
      };
    }

    const globalMode = isGlobalCodexDir(abs, opts.projectSlug);
    const proj = inferProjectFromPath(abs, opts.projectSlug, opts.projectName);

    if (globalMode) {
      // Global ~/.codex instructions → userLessons
      for (const fileName of ["AGENTS.md", "AGENTS.override.md", "instructions.md"]) {
        const full = join(abs, fileName);
        if (existsSync(full) && statSync(full).isFile()) {
          importSectionsAsUserLessons(
            readFileSync(full, "utf8"),
            fileName,
            `Codex ${fileName}`,
            toValidTags(["imported", "codex", "instructions"]),
            userLessons,
          );
        }
      }
      for (const memFolder of ["memories", "memory"]) {
        const dir = join(abs, memFolder);
        if (!existsSync(dir) || !statSync(dir).isDirectory()) continue;
        for (const name of readdirSync(dir).sort()) {
          if (!name.endsWith(".md") || name.startsWith(".")) continue;
          const full = join(dir, name);
          if (!statSync(full).isFile()) continue;
          importMemoryFile(full, `${memFolder}/${name}`, {
            globalMode: true,
            projectSlug: proj.slug,
            projectContexts,
            workspaceLessons,
            userLessons,
          });
        }
      }

      return {
        adapter: "codex",
        sourceAgent: SOURCE_AGENT,
        projects,
        projectContexts: dedupePlannedContexts(projectContexts),
        workspaceLessons,
        userLessons,
      };
    }

    // Repo root mode: AGENTS.md, AGENTS.override.md, nested **/AGENTS.md, .codex/memories/*.md
    const agentsFiles = walkFiles(abs, {
      predicate: (_full, name) =>
        name === "AGENTS.md" || name === "AGENTS.override.md",
    });

    for (const filePath of agentsFiles) {
      const rel = relative(abs, filePath).replace(/\\/g, "/");
      const fileName = basename(filePath);
      const dirRel = dirname(rel);
      const isOverride = fileName === "AGENTS.override.md";
      let prefix: string;
      if (dirRel === ".") {
        prefix = isOverride ? "codex/override" : "codex/agents";
      } else {
        const subSlug = relPathToKeySegment(dirRel);
        prefix = isOverride
          ? `codex/override/${subSlug}`
          : `codex/agents/${subSlug}`;
      }
      importSectionsAsContext(
        proj.slug,
        prefix,
        readFileSync(filePath, "utf8"),
        rel,
        dirRel === "." ? fileName : `${dirRel}/${fileName}`,
        toValidTags(["imported", "codex"]),
        projectContexts,
      );
    }

    // Optional .codex/memories/*.md or .codex/memory/*.md
    for (const memFolder of ["memories", "memory"]) {
      const dir = join(abs, ".codex", memFolder);
      if (!existsSync(dir) || !statSync(dir).isDirectory()) continue;
      for (const name of readdirSync(dir).sort()) {
        if (!name.endsWith(".md") || name.startsWith(".")) continue;
        const full = join(dir, name);
        if (!statSync(full).isFile()) continue;
        importMemoryFile(full, `.codex/${memFolder}/${name}`, {
          globalMode: false,
          projectSlug: proj.slug,
          projectContexts,
          workspaceLessons,
          userLessons,
        });
      }
    }

    if (projectContexts.length > 0) projects.push(proj);

    return {
      adapter: "codex",
      sourceAgent: SOURCE_AGENT,
      projects,
      projectContexts: dedupePlannedContexts(projectContexts),
      workspaceLessons,
      userLessons,
    };
  },
};
