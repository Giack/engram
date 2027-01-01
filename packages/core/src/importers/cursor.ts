import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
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
  frontmatterString,
  frontmatterTags,
  humanizeSlug,
  inferProjectFromPath,
  parseFrontmatter,
  splitH2Sections,
  toKebabSlug,
  toValidTags,
} from "./utils.js";

const SOURCE_AGENT = "import-cursor";

function importMdcRule(
  filePath: string,
  sourcePath: string,
  projectSlug: string,
  out: PlannedProjectContext[],
): void {
  const raw = readFileSync(filePath, "utf8");
  const { attributes, body } = parseFrontmatter(raw);
  const trimmedBody = body.trim();
  if (!trimmedBody) return;

  const fileName = basename(filePath);
  const ruleSlug = toKebabSlug(fileName.replace(/\.(mdc|md)$/i, ""));
  const description = frontmatterString(attributes, "description");
  const globsRaw = attributes["globs"];
  const globs = Array.isArray(globsRaw)
    ? globsRaw.join(", ")
    : typeof globsRaw === "string"
      ? globsRaw.trim()
      : "";
  const alwaysApply = attributes["alwaysApply"] === true;

  const metaLines: string[] = [];
  if (globs) metaLines.push(`Globs: ${globs}`);
  if (alwaysApply) metaLines.push("Always apply: true");
  const content =
    metaLines.length > 0
      ? `${metaLines.join("\n")}\n\n${trimmedBody}`
      : trimmedBody;

  const title = clampTitle(
    description ?? extractH1Title(trimmedBody) ?? humanizeSlug(ruleSlug),
  );
  const tags = toValidTags([
    "imported",
    "cursor",
    "rules",
    alwaysApply ? "always-apply" : undefined,
    ...frontmatterTags(attributes),
  ]);

  out.push(
    ...expandChunkedRecords({
      project_slug: projectSlug,
      key: fitLogicalKey(`cursor/rules/${ruleSlug}`),
      title,
      content,
      tags,
      source_path: sourcePath,
    }),
  );
}

function importLegacyCursorrules(
  filePath: string,
  sourcePath: string,
  projectSlug: string,
  out: PlannedProjectContext[],
): void {
  const raw = readFileSync(filePath, "utf8").trim();
  if (!raw) return;
  const sections = splitH2Sections(raw);
  const hasH2 = sections.some((s) => Boolean(s.heading));
  const tags = toValidTags(["imported", "cursor", "rules"]);

  if (!hasH2) {
    out.push(
      ...expandChunkedRecords({
        project_slug: projectSlug,
        key: "cursor/rules/legacy",
        title: clampTitle(extractH1Title(raw) ?? "Cursor Rules"),
        content: raw,
        tags,
        source_path: sourcePath,
      }),
    );
    return;
  }

  for (const s of sections) {
    const key = s.heading
      ? fitLogicalKey(`cursor/rules/legacy/${toKebabSlug(s.heading)}`)
      : "cursor/rules/legacy/overview";
    out.push(
      ...expandChunkedRecords({
        project_slug: projectSlug,
        key,
        title: clampTitle(s.heading || "Cursor Rules"),
        content: s.content,
        tags,
        source_path: sourcePath,
      }),
    );
  }
}

export const cursorAdapter: AgentImporterAdapter = {
  name: "cursor",
  sourceAgent: SOURCE_AGENT,

  plan(opts: PlanOptions): AgentImportPlan {
    const abs = resolve(opts.source);
    if (!existsSync(abs)) {
      throw new Error(`Source not found: ${opts.source}`);
    }

    const projectContexts: PlannedProjectContext[] = [];
    const st = statSync(abs);

    // Case 1: Single .mdc or .cursorrules file
    if (st.isFile()) {
      const fileName = basename(abs);
      const proj = inferProjectFromPath(
        dirname(abs),
        opts.projectSlug,
        opts.projectName,
      );
      if (fileName === ".cursorrules") {
        importLegacyCursorrules(abs, fileName, proj.slug, projectContexts);
      } else {
        importMdcRule(abs, fileName, proj.slug, projectContexts);
      }
      return {
        adapter: "cursor",
        sourceAgent: SOURCE_AGENT,
        projects: projectContexts.length > 0 ? [proj] : [],
        projectContexts: dedupePlannedContexts(projectContexts),
        workspaceLessons: [],
        userLessons: [],
      };
    }

    // Case 2: Directly pointing at .cursor/rules
    if (
      basename(abs) === "rules" &&
      basename(dirname(abs)) === ".cursor"
    ) {
      const proj = inferProjectFromPath(
        resolve(abs, "../.."),
        opts.projectSlug,
        opts.projectName,
      );
      for (const name of readdirSync(abs).sort()) {
        if (name.startsWith(".")) continue;
        if (!name.endsWith(".mdc") && !name.endsWith(".md")) continue;
        const full = join(abs, name);
        if (!statSync(full).isFile()) continue;
        importMdcRule(full, `.cursor/rules/${name}`, proj.slug, projectContexts);
      }
      return {
        adapter: "cursor",
        sourceAgent: SOURCE_AGENT,
        projects: projectContexts.length > 0 ? [proj] : [],
        projectContexts: dedupePlannedContexts(projectContexts),
        workspaceLessons: [],
        userLessons: [],
      };
    }

    // Case 3: Repo root containing .cursor/rules/* and/or .cursorrules
    const proj = inferProjectFromPath(abs, opts.projectSlug, opts.projectName);
    const rulesDir = join(abs, ".cursor", "rules");
    if (existsSync(rulesDir) && statSync(rulesDir).isDirectory()) {
      for (const name of readdirSync(rulesDir).sort()) {
        if (name.startsWith(".")) continue;
        if (!name.endsWith(".mdc") && !name.endsWith(".md")) continue;
        const full = join(rulesDir, name);
        if (!statSync(full).isFile()) continue;
        importMdcRule(full, `.cursor/rules/${name}`, proj.slug, projectContexts);
      }
    }

    const legacy = join(abs, ".cursorrules");
    if (existsSync(legacy) && statSync(legacy).isFile()) {
      importLegacyCursorrules(legacy, ".cursorrules", proj.slug, projectContexts);
    }

    return {
      adapter: "cursor",
      sourceAgent: SOURCE_AGENT,
      projects: projectContexts.length > 0 ? [proj] : [],
      projectContexts: dedupePlannedContexts(projectContexts),
      workspaceLessons: [],
      userLessons: [],
    };
  },
};
