import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { basename, join, relative, resolve } from "node:path";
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
  toProjectSlug,
  toValidTags,
} from "./utils.js";

const SOURCE_AGENT = "import-claude-code";

const CLAUDE_PATH_MARKERS = new Set([
  "workspace",
  "workspaces",
  "projects",
  "repos",
  "repo",
  "src",
  "dev",
  "code",
  "git",
  "github",
  "home",
  "users",
]);

/**
 * Infer a readable project slug from a Claude Code encoded project directory name
 * (e.g. `-Users-alice-Workspace-my-app` → `my-app`).
 */
export function inferClaudeProjectSlug(dirName: string): string {
  const cleaned = dirName.replace(/^-+/, "");
  const parts = cleaned.split("-").filter(Boolean);
  if (parts.length === 0) return "claude-project";

  let lastMarkerIdx = -1;
  for (let i = 0; i < parts.length; i++) {
    if (CLAUDE_PATH_MARKERS.has(parts[i]!.toLowerCase())) {
      lastMarkerIdx = i;
    }
  }
  if (lastMarkerIdx !== -1 && lastMarkerIdx < parts.length - 1) {
    return toProjectSlug(parts.slice(lastMarkerIdx + 1).join("-"));
  }
  // Fallback: take the last 2 segments when there are >= 3 segments, else full name
  if (parts.length >= 3) {
    return toProjectSlug(parts.slice(-2).join("-"));
  }
  return toProjectSlug(parts.join("-"));
}

function stripLinkedIndexBullets(body: string, siblingFiles: Set<string>): string {
  const lines = body.replace(/\r\n/g, "\n").split("\n");
  const kept: string[] = [];
  const linkBulletRe = /^\s*[-*]\s+\[[^\]]+\]\(([^)#]+)(?:#[^)]*)?\)/;

  for (const line of lines) {
    if (/^#\s+/.test(line) && kept.every((l) => l.trim() === "")) continue;
    const m = linkBulletRe.exec(line);
    if (m) {
      const target = basename(m[1]!.trim());
      if (siblingFiles.has(target)) continue;
    }
    kept.push(line);
  }
  return kept.join("\n").trim();
}

function importMarkdownIntoContext(
  projectSlug: string,
  keyPrefix: string,
  rawMd: string,
  sourcePath: string,
  defaultTitle: string,
  tags: string[],
  out: PlannedProjectContext[],
): void {
  const { body } = parseFrontmatter(rawMd);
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
  for (const section of sections) {
    const key = section.heading
      ? fitLogicalKey(`${keyPrefix}/${toKebabSlug(section.heading)}`)
      : hasH2
        ? fitLogicalKey(`${keyPrefix}/overview`)
        : fitLogicalKey(keyPrefix);
    const title = section.heading || h1 || defaultTitle;
    out.push(
      ...expandChunkedRecords({
        project_slug: projectSlug,
        key,
        title: clampTitle(title),
        content: section.content,
        tags,
        source_path: sourcePath,
      }),
    );
  }
}

function importMemoryFile(
  filePath: string,
  sourcePath: string,
  projectSlug: string,
  siblingFiles: Set<string>,
  projectContexts: PlannedProjectContext[],
  workspaceLessons: PlannedLesson[],
  userLessons: PlannedLesson[],
): boolean {
  const raw = readFileSync(filePath, "utf8");
  const fileName = basename(filePath);
  const fileSlug = toKebabSlug(basename(fileName, ".md"));
  const { attributes, body } = parseFrontmatter(raw);
  const isIndex = fileName.toUpperCase() === "MEMORY.MD";

  const content = isIndex
    ? stripLinkedIndexBullets(body, siblingFiles)
    : body.trim();
  if (!content) return false;

  const fmType = frontmatterString(attributes, "type")?.toLowerCase();
  const fmName = frontmatterString(attributes, "name");
  const fmDesc = frontmatterString(attributes, "description");
  const h1 = extractH1Title(content);
  const title = clampTitle(fmName ?? h1 ?? fmDesc ?? humanizeSlug(fileSlug));
  const extraTags = frontmatterTags(attributes);

  if (isIndex) {
    projectContexts.push(
      ...expandChunkedRecords({
        project_slug: projectSlug,
        key: "memory/index",
        title: clampTitle(fmName ?? h1 ?? "Memory Index"),
        content,
        tags: toValidTags(["imported", "claude-code", "memory", ...extraTags]),
        source_path: sourcePath,
      }),
    );
    return true;
  }

  if (fmType === "user") {
    userLessons.push(
      ...expandChunkedLessons({
        title,
        content,
        tags: toValidTags(["imported", "claude-code", "user", ...extraTags]),
        source_path: sourcePath,
      }),
    );
    return false;
  }

  if (fmType === "feedback") {
    workspaceLessons.push(
      ...expandChunkedLessons({
        title,
        content,
        tags: toValidTags(["imported", "claude-code", "feedback", ...extraTags]),
        source_path: sourcePath,
      }),
    );
    return false;
  }

  if (fmType === "reference") {
    projectContexts.push(
      ...expandChunkedRecords({
        project_slug: projectSlug,
        key: fitLogicalKey(`reference/${fileSlug}`),
        title,
        content,
        tags: toValidTags(["imported", "claude-code", "reference", ...extraTags]),
        source_path: sourcePath,
      }),
    );
    return true;
  }

  // "project" or untyped memory file → project context
  const tags = fmType === "project"
    ? toValidTags(["imported", "claude-code", "project", ...extraTags])
    : toValidTags(["imported", "claude-code", ...extraTags]);
  projectContexts.push(
    ...expandChunkedRecords({
      project_slug: projectSlug,
      key: fitLogicalKey(`memory/${fileSlug}`),
      title,
      content,
      tags,
      source_path: sourcePath,
    }),
  );
  return true;
}

function importMemoryDir(
  memDir: string,
  rootForRel: string,
  projectSlug: string,
  projectContexts: PlannedProjectContext[],
  workspaceLessons: PlannedLesson[],
  userLessons: PlannedLesson[],
): boolean {
  const mdFiles = readdirSync(memDir)
    .filter((f) => f.endsWith(".md") && !f.startsWith("."))
    .sort();
  if (mdFiles.length === 0) return false;

  const siblings = new Set(mdFiles);
  let addedProjectContext = false;

  for (const name of mdFiles) {
    const full = join(memDir, name);
    if (!statSync(full).isFile()) continue;
    const rel = relative(rootForRel, full) || name;
    const usedProject = importMemoryFile(
      full,
      rel,
      projectSlug,
      siblings,
      projectContexts,
      workspaceLessons,
      userLessons,
    );
    if (usedProject) addedProjectContext = true;
  }

  return addedProjectContext;
}

export const claudeCodeAdapter: AgentImporterAdapter = {
  name: "claude-code",
  sourceAgent: SOURCE_AGENT,

  plan(opts: PlanOptions): AgentImportPlan {
    const abs = resolve(opts.source);
    if (!existsSync(abs)) {
      throw new Error(`Source not found: ${opts.source}`);
    }

    const projectsMap = new Map<string, PlannedProject>();
    const projectContexts: PlannedProjectContext[] = [];
    const workspaceLessons: PlannedLesson[] = [];
    const userLessons: PlannedLesson[] = [];

    const ensureProject = (slug: string, name?: string) => {
      if (!projectsMap.has(slug)) {
        projectsMap.set(slug, {
          slug,
          name: clampTitle(name ?? humanizeSlug(slug), slug),
        });
      }
    };

    const st = statSync(abs);

    // Case 1: Single markdown file
    if (st.isFile()) {
      const fileName = basename(abs);
      const proj = inferProjectFromPath(
        join(abs, ".."),
        opts.projectSlug,
        opts.projectName,
      );
      if (fileName.toUpperCase() === "CLAUDE.MD") {
        const raw = readFileSync(abs, "utf8");
        importMarkdownIntoContext(
          proj.slug,
          "claude",
          raw,
          fileName,
          "Claude Instructions",
          toValidTags(["imported", "claude-code", "instructions"]),
          projectContexts,
        );
        if (projectContexts.length > 0) {
          ensureProject(proj.slug, proj.name);
        }
      } else {
        const usedProject = importMemoryFile(
          abs,
          fileName,
          proj.slug,
          new Set(),
          projectContexts,
          workspaceLessons,
          userLessons,
        );
        if (usedProject) ensureProject(proj.slug, proj.name);
      }

      return {
        adapter: "claude-code",
        sourceAgent: SOURCE_AGENT,
        projects: [...projectsMap.values()],
        projectContexts: dedupePlannedContexts(projectContexts),
        workspaceLessons,
        userLessons,
      };
    }

    // Case 2: Single Claude memory directory (e.g. ~/.claude/projects/<enc>/memory)
    if (basename(abs) === "memory") {
      const parentName = basename(resolve(abs, ".."));
      const slug = opts.projectSlug
        ? toProjectSlug(opts.projectSlug)
        : inferClaudeProjectSlug(parentName);
      const name = opts.projectName ?? humanizeSlug(slug);
      const used = importMemoryDir(
        abs,
        abs,
        slug,
        projectContexts,
        workspaceLessons,
        userLessons,
      );
      if (used) ensureProject(slug, name);

      return {
        adapter: "claude-code",
        sourceAgent: SOURCE_AGENT,
        projects: [...projectsMap.values()],
        projectContexts: dedupePlannedContexts(projectContexts),
        workspaceLessons,
        userLessons,
      };
    }

    // Case 3: ~/.claude/projects root containing <encoded-project>/memory/*.md
    let foundMultiProject = false;
    for (const entry of readdirSync(abs).sort()) {
      if (entry.startsWith(".")) continue;
      const subDir = join(abs, entry);
      if (!statSync(subDir).isDirectory()) continue;
      const memDir = join(subDir, "memory");
      if (existsSync(memDir) && statSync(memDir).isDirectory()) {
        foundMultiProject = true;
        const slug = opts.projectSlug
          ? toProjectSlug(opts.projectSlug)
          : inferClaudeProjectSlug(entry);
        const name = opts.projectName ?? humanizeSlug(slug);
        const used = importMemoryDir(
          memDir,
          abs,
          slug,
          projectContexts,
          workspaceLessons,
          userLessons,
        );
        if (used) ensureProject(slug, name);
      }
    }

    if (foundMultiProject) {
      return {
        adapter: "claude-code",
        sourceAgent: SOURCE_AGENT,
        projects: [...projectsMap.values()].sort((a, b) =>
          a.slug.localeCompare(b.slug),
        ),
        projectContexts: dedupePlannedContexts(projectContexts),
        workspaceLessons,
        userLessons,
      };
    }

    // Case 4: Repository root with CLAUDE.md, .claude/CLAUDE.md, .claude/rules/*.md
    const proj = inferProjectFromPath(abs, opts.projectSlug, opts.projectName);
    const rootClaude = join(abs, "CLAUDE.md");
    if (existsSync(rootClaude) && statSync(rootClaude).isFile()) {
      importMarkdownIntoContext(
        proj.slug,
        "claude",
        readFileSync(rootClaude, "utf8"),
        "CLAUDE.md",
        "Claude Instructions",
        toValidTags(["imported", "claude-code", "instructions"]),
        projectContexts,
      );
    }

    const nestedClaude = join(abs, ".claude", "CLAUDE.md");
    if (existsSync(nestedClaude) && statSync(nestedClaude).isFile()) {
      importMarkdownIntoContext(
        proj.slug,
        "claude/local",
        readFileSync(nestedClaude, "utf8"),
        ".claude/CLAUDE.md",
        "Claude Local Instructions",
        toValidTags(["imported", "claude-code", "instructions"]),
        projectContexts,
      );
    }

    const rulesDir = join(abs, ".claude", "rules");
    if (existsSync(rulesDir) && statSync(rulesDir).isDirectory()) {
      for (const name of readdirSync(rulesDir).sort()) {
        if (!name.endsWith(".md") || name.startsWith(".")) continue;
        const full = join(rulesDir, name);
        if (!statSync(full).isFile()) continue;
        const ruleSlug = toKebabSlug(basename(name, ".md"));
        const raw = readFileSync(full, "utf8");
        const { attributes, body } = parseFrontmatter(raw);
        const content = body.trim();
        if (!content) continue;
        const title = clampTitle(
          frontmatterString(attributes, "name") ??
            extractH1Title(content) ??
            humanizeSlug(ruleSlug),
        );
        projectContexts.push(
          ...expandChunkedRecords({
            project_slug: proj.slug,
            key: fitLogicalKey(`claude/rules/${ruleSlug}`),
            title,
            content,
            tags: toValidTags([
              "imported",
              "claude-code",
              "rules",
              ...frontmatterTags(attributes),
            ]),
            source_path: `.claude/rules/${name}`,
          }),
        );
      }
    }

    if (projectContexts.length > 0) {
      ensureProject(proj.slug, proj.name);
    }

    return {
      adapter: "claude-code",
      sourceAgent: SOURCE_AGENT,
      projects: [...projectsMap.values()],
      projectContexts: dedupePlannedContexts(projectContexts),
      workspaceLessons,
      userLessons,
    };
  },
};
