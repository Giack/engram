import { existsSync, readdirSync, statSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import {
  ProjectUpsertInputSchema,
  SaveLessonInputSchema,
  UpsertContextInputSchema,
} from "../schemas.js";
import { claudeCodeAdapter } from "./claude-code.js";
import { codexAdapter } from "./codex.js";
import { cursorAdapter } from "./cursor.js";
import { grokBuildAdapter } from "./grok-build.js";
import { markdownAdapter } from "./markdown.js";
import {
  ADAPTER_NAMES,
  type AdapterName,
  type AdapterOption,
  type AgentImportPlan,
  type AgentImporterAdapter,
  type ImportValidationIssue,
  type PlanOptions,
} from "./types.js";

export * from "./types.js";
export * from "./utils.js";
export { inferClaudeProjectSlug } from "./claude-code.js";

export const ADAPTERS: Record<AdapterName, AgentImporterAdapter> = {
  "claude-code": claudeCodeAdapter,
  codex: codexAdapter,
  "grok-build": grokBuildAdapter,
  cursor: cursorAdapter,
  markdown: markdownAdapter,
};

export function getAdapter(name: AdapterName): AgentImporterAdapter {
  return ADAPTERS[name];
}

export function isAdapterOption(value: string): value is AdapterOption {
  return (
    value === "auto" || (ADAPTER_NAMES as readonly string[]).includes(value)
  );
}

/** Auto-detect the best coding-agent adapter for a given source path. */
export function detectAdapter(sourcePath: string): AdapterName {
  const abs = resolve(sourcePath);
  if (!existsSync(abs)) {
    throw new Error(`Source not found: ${sourcePath}`);
  }
  const st = statSync(abs);

  if (st.isFile()) {
    const name = basename(abs);
    const lower = name.toLowerCase();
    if (name === ".cursorrules" || lower.endsWith(".mdc")) return "cursor";
    if (lower === "claude.md" || lower === "memory.md") return "claude-code";
    if (lower === "grok.md" || lower === "memories.json") return "grok-build";
    if (
      lower === "agents.md" ||
      lower === "agents.override.md" ||
      lower === "instructions.md"
    ) {
      return "codex";
    }
    return "markdown";
  }

  const base = basename(abs).toLowerCase();
  if (
    existsSync(join(abs, ".cursorrules")) ||
    existsSync(join(abs, ".cursor", "rules")) ||
    (base === "rules" && basename(resolve(abs, "..")) === ".cursor")
  ) {
    return "cursor";
  }

  if (
    existsSync(join(abs, "CLAUDE.md")) ||
    existsSync(join(abs, ".claude")) ||
    existsSync(join(abs, "MEMORY.md"))
  ) {
    return "claude-code";
  }

  // Check ~/.claude/projects/<encoded>/memory/*.md layout
  try {
    const entries = readdirSync(abs);
    for (const entry of entries) {
      if (entry.startsWith(".")) continue;
      const sub = join(abs, entry, "memory");
      if (existsSync(sub) && statSync(sub).isDirectory()) {
        const hasMd = readdirSync(sub).some((f) => f.endsWith(".md"));
        if (hasMd) return "claude-code";
      }
    }
    if (base === "memory" && entries.some((f) => f.endsWith(".md"))) {
      return "claude-code";
    }
  } catch {
    // ignore unreadable subdirs during detection
  }

  if (
    existsSync(join(abs, "GROK.md")) ||
    existsSync(join(abs, ".grok")) ||
    base === ".grok" ||
    base === "grok"
  ) {
    return "grok-build";
  }

  if (
    existsSync(join(abs, "AGENTS.md")) ||
    existsSync(join(abs, "AGENTS.override.md")) ||
    existsSync(join(abs, ".codex")) ||
    base === ".codex" ||
    base === "codex" ||
    existsSync(join(abs, "instructions.md"))
  ) {
    return "codex";
  }

  return "markdown";
}

export function planAgentImport(
  adapterOption: AdapterOption,
  opts: PlanOptions,
): AgentImportPlan {
  const name =
    adapterOption === "auto" ? detectAdapter(opts.source) : adapterOption;
  return getAdapter(name).plan(opts);
}

/** Validate every planned payload against @engram/core Zod schemas. */
export function validateAgentImportPlan(
  plan: AgentImportPlan,
): ImportValidationIssue[] {
  const issues: ImportValidationIssue[] = [];

  plan.projects.forEach((p, index) => {
    const r = ProjectUpsertInputSchema.safeParse({
      slug: p.slug,
      name: p.name,
    });
    if (!r.success) {
      issues.push({
        kind: "project",
        index,
        message: r.error.issues
          .map((i) => `${i.path.join(".")}: ${i.message}`)
          .join("; "),
      });
    }
  });

  plan.projectContexts.forEach((c, index) => {
    const r = UpsertContextInputSchema.safeParse({
      project_slug: c.project_slug,
      key: c.key,
      title: c.title,
      content: c.content,
      tags: c.tags,
      source_agent: plan.sourceAgent,
    });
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

  plan.workspaceLessons.forEach((l, index) => {
    const r = SaveLessonInputSchema.safeParse({
      scope: "workspace",
      title: l.title,
      content: l.content,
      tags: l.tags,
      source_agent: plan.sourceAgent,
      pinned: l.pinned ?? false,
    });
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

  plan.userLessons.forEach((l, index) => {
    const r = SaveLessonInputSchema.safeParse({
      scope: "user",
      title: l.title,
      content: l.content,
      tags: l.tags,
      source_agent: plan.sourceAgent,
      pinned: l.pinned ?? false,
    });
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

export function formatAgentDryRun(
  plan: AgentImportPlan,
  opts: { skipUserLessons?: boolean } = {},
): string {
  const lines: string[] = [];
  lines.push(`Adapter: ${plan.adapter} (source_agent=${plan.sourceAgent})`);
  lines.push(`Projects discovered: ${plan.projects.length}`);
  for (const p of plan.projects) {
    const count = plan.projectContexts.filter(
      (c) => c.project_slug === p.slug,
    ).length;
    lines.push(`  - ${p.slug} (${p.name}) → ${count} context item(s)`);
  }
  lines.push(`Project context items: ${plan.projectContexts.length}`);
  for (const c of plan.projectContexts) {
    lines.push(
      `  - ${c.project_slug} / ${c.key} (${c.content.length} chars) ← ${c.source_path}`,
    );
  }
  lines.push(`Workspace lessons: ${plan.workspaceLessons.length}`);
  for (const l of plan.workspaceLessons) {
    lines.push(`  - "${l.title}" (${l.content.length} chars) ← ${l.source_path}`);
  }
  lines.push(
    `User lessons: ${plan.userLessons.length}${opts.skipUserLessons ? " (skipped)" : ""}`,
  );
  if (!opts.skipUserLessons) {
    for (const l of plan.userLessons) {
      lines.push(
        `  - "${l.title}" (${l.content.length} chars) ← ${l.source_path}`,
      );
    }
  }
  const issues = validateAgentImportPlan(plan);
  if (issues.length > 0) {
    lines.push(`Validation: FAILED (${issues.length} issue(s))`);
    for (const issue of issues) {
      lines.push(`  ! [${issue.kind}#${issue.index}] ${issue.message}`);
    }
  } else {
    lines.push("Validation: OK (all payloads match @engram/core Zod schemas)");
  }
  return lines.join("\n");
}
