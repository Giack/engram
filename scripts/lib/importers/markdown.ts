import { existsSync, readFileSync, statSync } from "node:fs";
import { basename, dirname, relative, resolve, join } from "node:path";
import { planImport as planLegacyContextTree } from "../context-import.js";
import type {
  AgentImportPlan,
  AgentImporterAdapter,
  PlannedProjectContext,
  PlanOptions,
} from "./types.js";
import {
  clampTitle,
  dedupePlannedContexts,
  expandChunkedRecords,
  extractH1Title,
  fitLogicalKey,
  humanizeSlug,
  inferProjectFromPath,
  mapHeadingToLogicalKey,
  parseFrontmatter,
  relPathToKeySegment,
  splitH2Sections,
  toKebabSlug,
  toProjectSlug,
  toValidTags,
  walkFiles,
} from "./utils.js";

const SOURCE_AGENT = "import-markdown";

function isMultiProjectTree(absDir: string): boolean {
  const projectsDir = join(absDir, "projects");
  return (
    (existsSync(projectsDir) && statSync(projectsDir).isDirectory()) ||
    existsSync(join(absDir, "profile.md")) ||
    existsSync(join(absDir, "inbox.md"))
  );
}

function importSingleMdFile(
  filePath: string,
  relPath: string,
  projectSlug: string,
  useCanonicalHeadings: boolean,
  out: PlannedProjectContext[],
): void {
  const raw = readFileSync(filePath, "utf8");
  const { body } = parseFrontmatter(raw);
  const trimmed = body.trim();
  if (!trimmed) return;

  const sections = splitH2Sections(trimmed);
  const h1 = extractH1Title(trimmed);
  const relKeyBase = relPathToKeySegment(relPath) || "notes";
  const tags = toValidTags(["imported", "markdown"]);

  if (sections.length === 0) {
    out.push(
      ...expandChunkedRecords({
        project_slug: projectSlug,
        key: fitLogicalKey(relKeyBase),
        title: clampTitle(h1 ?? humanizeSlug(toKebabSlug(basename(relPath, ".md")))),
        content: trimmed,
        tags,
        source_path: relPath,
      }),
    );
    return;
  }

  for (const s of sections) {
    let key: string;
    if (!s.heading) {
      key = useCanonicalHeadings ? "overview" : fitLogicalKey(`${relKeyBase}/overview`);
    } else if (useCanonicalHeadings) {
      key = mapHeadingToLogicalKey(s.heading, { customNamespace: "notes" });
    } else {
      key = fitLogicalKey(`${relKeyBase}/${toKebabSlug(s.heading)}`);
    }
    const title = s.heading || h1 || humanizeSlug(toKebabSlug(basename(relPath, ".md")));
    out.push(
      ...expandChunkedRecords({
        project_slug: projectSlug,
        key,
        title: clampTitle(title),
        content: s.content,
        tags,
        source_path: relPath,
      }),
    );
  }
}

export const markdownAdapter: AgentImporterAdapter = {
  name: "markdown",
  sourceAgent: SOURCE_AGENT,

  plan(opts: PlanOptions): AgentImportPlan {
    const abs = resolve(opts.source);
    if (!existsSync(abs)) {
      throw new Error(`Source not found: ${opts.source}`);
    }

    const st = statSync(abs);

    // Case 1: Single markdown file
    if (st.isFile()) {
      const proj = inferProjectFromPath(
        dirname(abs),
        opts.projectSlug,
        opts.projectName,
      );
      const projectContexts: PlannedProjectContext[] = [];
      importSingleMdFile(abs, basename(abs), proj.slug, true, projectContexts);
      return {
        adapter: "markdown",
        sourceAgent: SOURCE_AGENT,
        projects: projectContexts.length > 0 ? [proj] : [],
        projectContexts: dedupePlannedContexts(projectContexts),
        workspaceLessons: [],
        userLessons: [],
      };
    }

    // Case 2: Multi-project markdown tree (projects/, profile.md, inbox.md)
    if (isMultiProjectTree(abs)) {
      const legacy = planLegacyContextTree(abs);
      const projects = legacy.projects.map((p) => ({
        slug: toProjectSlug(p.slug),
        name: p.name,
      }));
      const projectContexts = legacy.projectContexts.map((c) => ({
        ...c,
        project_slug: toProjectSlug(c.project_slug),
        // Replace legacy personal tags with generic markdown tags
        tags: toValidTags(
          c.tags.map((t) => (t === "giack" ? "markdown" : t)),
          ["imported", "markdown"],
        ),
      }));
      return {
        adapter: "markdown",
        sourceAgent: SOURCE_AGENT,
        projects,
        projectContexts: dedupePlannedContexts(projectContexts),
        workspaceLessons: legacy.workspaceLessons,
        userLessons: legacy.userLessons,
      };
    }

    // Case 3: Generic folder of markdown files → single project
    const proj = inferProjectFromPath(abs, opts.projectSlug, opts.projectName);
    const mdFiles = walkFiles(abs, {
      predicate: (_full, name) =>
        name.endsWith(".md") && name.toLowerCase() !== "readme.md",
    });

    const projectContexts: PlannedProjectContext[] = [];
    for (const full of mdFiles) {
      const rel = relative(abs, full).replace(/\\/g, "/");
      importSingleMdFile(full, rel, proj.slug, mdFiles.length === 1, projectContexts);
    }

    return {
      adapter: "markdown",
      sourceAgent: SOURCE_AGENT,
      projects: projectContexts.length > 0 ? [proj] : [],
      projectContexts: dedupePlannedContexts(projectContexts),
      workspaceLessons: [],
      userLessons: [],
    };
  },
};
