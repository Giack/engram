import { existsSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join, relative, resolve } from "node:path";
import {
  BRIEF_FULL_BODY_KEYS,
  contentHash,
  detectAdapter,
  estimateTokens,
  planAgentImport,
  scanSecrets,
  walkFiles,
  type AdapterName,
  type AdapterOption,
} from "@engram/core";

export interface AuditOptions {
  /** Explicit files or directories to audit. When omitted, auto-discovers standard agent memory paths. */
  sources?: string[];
  /** Force a specific importer adapter (default: auto). */
  from?: AdapterOption;
  /** Project root used for auto-discovery and relative path formatting. */
  cwd?: string;
  /** Home directory used for user-level discovery (`~/.claude/projects`, `~/.codex`). */
  homeDir?: string;
  /** Skip home-directory discovery when auto-discovering sources. */
  cwdOnly?: boolean;
  /** Max token budget for estimated Engram compact brief (default: 1800). */
  maxBriefTokens?: number;
}

export interface AuditScannedSource {
  path: string;
  adapter: AdapterName;
  files_count: number;
  tokens: number;
}

export interface AuditSecretFinding {
  file: string;
  rule: string;
  line: number;
  count: number;
}

export interface AuditOversizedFile {
  file: string;
  adapter: AdapterName;
  lines: number;
  tokens: number;
  reason: string;
}

export interface AuditDuplicateGroup {
  title: string;
  content_hash: string;
  files: string[];
  count: number;
}

export interface AuditReport {
  scanned_sources: AuditScannedSource[];
  files_scanned: number;
  adapters_detected: AdapterName[];
  cross_agent_fragmentation: boolean;
  tokens: {
    total_static_tokens: number;
    estimated_engram_brief_tokens: number;
    estimated_savings_tokens: number;
    estimated_savings_pct: number;
  };
  planned_items: {
    projects: number;
    project_contexts: number;
    workspace_lessons: number;
    user_lessons: number;
  };
  secrets: {
    total_findings: number;
    affected_files: number;
    findings: AuditSecretFinding[];
  };
  hygiene: {
    oversized_files: AuditOversizedFile[];
    duplicates: AuditDuplicateGroup[];
  };
}

const CODING_AGENT_ADAPTERS = new Set<AdapterName>([
  "claude-code",
  "cursor",
  "codex",
  "grok-build",
]);

const TEXT_EXTENSIONS = new Set([
  ".md",
  ".mdc",
  ".txt",
  ".json",
  ".yaml",
  ".yml",
]);

const OVERSIZED_LINES_THRESHOLD = 200;
const OVERSIZED_TOKENS_THRESHOLD = 1500;
const COMPACT_INDEX_TOKENS_PER_ITEM = 18;
const BRIEF_HEADER_TOKENS = 20;
const BRIEF_MAX_WORKSPACE_LESSONS = 5;
const BRIEF_MAX_USER_LESSONS = 3;

function displayPath(absPath: string, cwd: string, homeDir: string): string {
  const rel = relative(cwd, absPath);
  if (rel && !rel.startsWith("..") && !rel.startsWith("/")) {
    return rel;
  }
  if (absPath === cwd) return ".";
  if (absPath.startsWith(`${homeDir}/`)) {
    return `~/${absPath.slice(homeDir.length + 1)}`;
  }
  return absPath;
}

function isAuditableFile(filePath: string): boolean {
  const name = basename(filePath);
  if (name === ".cursorrules") return true;
  const dot = name.lastIndexOf(".");
  if (dot === -1) return false;
  return TEXT_EXTENSIONS.has(name.slice(dot).toLowerCase());
}

function lineNumberAtOffset(text: string, offset: number): number {
  let line = 1;
  const end = Math.min(offset, text.length);
  for (let i = 0; i < end; i += 1) {
    if (text.charCodeAt(i) === 10) line += 1;
  }
  return line;
}

function countLines(text: string): number {
  if (!text) return 0;
  let lines = 1;
  for (let i = 0; i < text.length; i += 1) {
    if (text.charCodeAt(i) === 10) lines += 1;
  }
  return text.endsWith("\n") ? lines - 1 : lines;
}

function discoverSources(cwd: string, homeDir: string, cwdOnly: boolean): string[] {
  const candidates: string[] = [
    join(cwd, "CLAUDE.md"),
    join(cwd, ".claude", "rules"),
    join(cwd, "AGENTS.md"),
    join(cwd, "AGENTS.override.md"),
    join(cwd, ".cursor", "rules"),
    join(cwd, ".cursorrules"),
    join(cwd, "GROK.md"),
    join(cwd, ".grok"),
  ];

  // Include .claude only if .claude/rules doesn't already cover it, avoiding redundant discovery.
  if (!existsSync(join(cwd, ".claude", "rules"))) {
    candidates.push(join(cwd, ".claude"));
  }

  if (!cwdOnly) {
    candidates.push(
      join(homeDir, ".claude", "projects"),
      join(homeDir, ".codex"),
    );
  }

  const seen = new Set<string>();
  const found: string[] = [];
  for (const c of candidates) {
    const abs = resolve(c);
    if (seen.has(abs)) continue;
    if (!existsSync(abs)) continue;
    seen.add(abs);
    found.push(abs);
  }
  return found;
}

function collectFilesFromSource(sourcePath: string): string[] {
  const abs = resolve(sourcePath);
  if (!existsSync(abs)) return [];
  const st = statSync(abs);
  if (st.isFile()) {
    return isAuditableFile(abs) ? [abs] : [];
  }
  return walkFiles(abs, {
    includeHiddenDirs: true,
    predicate: (filePath) => isAuditableFile(filePath),
  });
}

function round1(n: number): number {
  return Number(n.toFixed(1));
}

/**
 * Audit coding-agent memory files completely offline & read-only.
 *
 * Measures static bootstrap token tax vs Engram's 2-layer compact brief,
 * scans for exposed credentials (NEVER returning raw secret values),
 * and reports oversized files, exact duplicates, and cross-agent fragmentation.
 */
export function runAudit(opts: AuditOptions = {}): AuditReport {
  const cwd = resolve(opts.cwd ?? process.cwd());
  const homeDir = resolve(opts.homeDir ?? homedir());
  const maxBriefTokens = opts.maxBriefTokens ?? 1800;
  const fromOption: AdapterOption = opts.from ?? "auto";

  const rawSources =
    opts.sources && opts.sources.length > 0
      ? opts.sources.map((s) => resolve(cwd, s))
      : discoverSources(cwd, homeDir, Boolean(opts.cwdOnly));

  const uniqueSources: string[] = [];
  const seenSources = new Set<string>();
  for (const s of rawSources) {
    if (!existsSync(s) || seenSources.has(s)) continue;
    seenSources.add(s);
    uniqueSources.push(s);
  }

  const scannedSources: AuditScannedSource[] = [];
  const adaptersDetected = new Set<AdapterName>();
  const seenFiles = new Set<string>();

  let totalStaticTokens = 0;
  const secretAgg = new Map<string, AuditSecretFinding>();
  const secretFiles = new Set<string>();
  const oversizedFiles: AuditOversizedFile[] = [];

  const dupBuckets = new Map<
    string,
    { title: string; files: Set<string>; count: number }
  >();

  let plannedProjects = 0;
  let plannedContexts = 0;
  let plannedWorkspaceLessons = 0;
  let plannedUserLessons = 0;
  const projectSlugs = new Set<string>();

  let fullBodyBriefTokens = 0;
  let indexedContextCount = 0;
  let plannedItemsCount = 0;

  for (const source of uniqueSources) {
    const adapter: AdapterName =
      fromOption === "auto" ? detectAdapter(source) : fromOption;
    adaptersDetected.add(adapter);

    const files = collectFilesFromSource(source);
    let sourceTokens = 0;
    let sourceUniqueFiles = 0;

    for (const file of files) {
      if (seenFiles.has(file)) continue;
      seenFiles.add(file);
      sourceUniqueFiles += 1;

      let text: string;
      try {
        text = readFileSync(file, "utf8");
      } catch {
        continue;
      }

      const rel = displayPath(file, cwd, homeDir);
      const tokens = estimateTokens(text);
      const lines = countLines(text);
      sourceTokens += tokens;
      totalStaticTokens += tokens;

      // Deterministic secret scan — store ONLY rule name, file, and line number.
      const findings = scanSecrets(text);
      if (findings.length > 0) {
        secretFiles.add(rel);
        for (const f of findings) {
          const line = lineNumberAtOffset(text, f.start);
          const key = `${rel}::${f.rule}::${line}`;
          const existing = secretAgg.get(key);
          if (existing) {
            existing.count += 1;
          } else {
            secretAgg.set(key, {
              file: rel,
              rule: f.rule,
              line,
              count: 1,
            });
          }
        }
      }

      // Oversized file detection
      const reasons: string[] = [];
      if (lines > OVERSIZED_LINES_THRESHOLD) {
        reasons.push(`>${OVERSIZED_LINES_THRESHOLD} lines`);
      }
      if (tokens > OVERSIZED_TOKENS_THRESHOLD) {
        reasons.push(`>${OVERSIZED_TOKENS_THRESHOLD} tokens`);
      }
      if (reasons.length > 0) {
        oversizedFiles.push({
          file: rel,
          adapter,
          lines,
          tokens,
          reason: reasons.join(", "),
        });
      }
    }

    if (sourceUniqueFiles > 0) {
      scannedSources.push({
        path: displayPath(source, cwd, homeDir),
        adapter,
        files_count: sourceUniqueFiles,
        tokens: sourceTokens,
      });
    }

    // Plan import purely in-memory to estimate progressive disclosure brief size & duplicates.
    try {
      const plan = planAgentImport(adapter, { source });
      for (const p of plan.projects) {
        projectSlugs.add(p.slug);
      }
      plannedContexts += plan.projectContexts.length;
      plannedWorkspaceLessons += plan.workspaceLessons.length;
      plannedUserLessons += plan.userLessons.length;

      for (const ctx of plan.projectContexts) {
        plannedItemsCount += 1;
        if (BRIEF_FULL_BODY_KEYS.has(ctx.key)) {
          fullBodyBriefTokens += estimateTokens(`${ctx.title}\n${ctx.content}`);
        } else {
          indexedContextCount += 1;
        }
        const hash = contentHash(ctx.title, ctx.content);
        const rel = displayPath(resolve(ctx.source_path), cwd, homeDir);
        const bucket = dupBuckets.get(hash);
        if (bucket) {
          bucket.files.add(rel);
          bucket.count += 1;
        } else {
          dupBuckets.set(hash, {
            title: ctx.title,
            files: new Set([rel]),
            count: 1,
          });
        }
      }

      const lessons = [...plan.workspaceLessons, ...plan.userLessons];
      for (const lesson of lessons) {
        plannedItemsCount += 1;
        const hash = contentHash(lesson.title, lesson.content);
        const rel = displayPath(resolve(lesson.source_path), cwd, homeDir);
        const bucket = dupBuckets.get(hash);
        if (bucket) {
          bucket.files.add(rel);
          bucket.count += 1;
        } else {
          dupBuckets.set(hash, {
            title: lesson.title,
            files: new Set([rel]),
            count: 1,
          });
        }
      }
    } catch {
      // Unparseable or empty source dir — raw file scan above already captured tokens & secrets.
    }
  }

  plannedProjects = projectSlugs.size;

  const indexedLessonsCount =
    Math.min(plannedWorkspaceLessons, BRIEF_MAX_WORKSPACE_LESSONS) +
    Math.min(plannedUserLessons, BRIEF_MAX_USER_LESSONS);

  let estimatedBriefTokens = 0;
  if (seenFiles.size > 0 && plannedItemsCount > 0) {
    const rawEstimate =
      BRIEF_HEADER_TOKENS +
      fullBodyBriefTokens +
      (indexedContextCount + indexedLessonsCount) * COMPACT_INDEX_TOKENS_PER_ITEM;
    estimatedBriefTokens = Math.min(rawEstimate, maxBriefTokens);
  }

  const savingsTokens = totalStaticTokens - estimatedBriefTokens;
  const savingsPct =
    totalStaticTokens > 0
      ? round1((savingsTokens / totalStaticTokens) * 100)
      : 0;

  const secretFindings = Array.from(secretAgg.values()).sort((a, b) => {
    if (a.file !== b.file) return a.file.localeCompare(b.file);
    if (a.line !== b.line) return a.line - b.line;
    return a.rule.localeCompare(b.rule);
  });

  const totalSecretFindings = secretFindings.reduce(
    (sum, f) => sum + f.count,
    0,
  );

  const duplicates: AuditDuplicateGroup[] = [];
  for (const [hash, bucket] of dupBuckets) {
    if (bucket.count > 1) {
      duplicates.push({
        title: bucket.title,
        content_hash: hash,
        files: Array.from(bucket.files).sort(),
        count: bucket.count,
      });
    }
  }
  duplicates.sort((a, b) => b.count - a.count || a.title.localeCompare(b.title));

  oversizedFiles.sort((a, b) => b.tokens - a.tokens || a.file.localeCompare(b.file));

  const sortedAdapters = Array.from(adaptersDetected).sort();
  const codingAgentCount = sortedAdapters.filter((a) =>
    CODING_AGENT_ADAPTERS.has(a),
  ).length;

  return {
    scanned_sources: scannedSources,
    files_scanned: seenFiles.size,
    adapters_detected: sortedAdapters,
    cross_agent_fragmentation: codingAgentCount >= 2,
    tokens: {
      total_static_tokens: totalStaticTokens,
      estimated_engram_brief_tokens: estimatedBriefTokens,
      estimated_savings_tokens: savingsTokens,
      estimated_savings_pct: savingsPct,
    },
    planned_items: {
      projects: plannedProjects,
      project_contexts: plannedContexts,
      workspace_lessons: plannedWorkspaceLessons,
      user_lessons: plannedUserLessons,
    },
    secrets: {
      total_findings: totalSecretFindings,
      affected_files: secretFiles.size,
      findings: secretFindings,
    },
    hygiene: {
      oversized_files: oversizedFiles,
      duplicates,
    },
  };
}

export function formatAuditTerminal(
  report: AuditReport,
  opts: { color?: boolean } = {},
): string {
  const useColor =
    opts.color !== undefined
      ? opts.color
      : Boolean(process.stdout.isTTY) && !process.env["NO_COLOR"];

  const c = {
    bold: (s: string) => (useColor ? `\x1b[1m${s}\x1b[0m` : s),
    dim: (s: string) => (useColor ? `\x1b[2m${s}\x1b[0m` : s),
    green: (s: string) => (useColor ? `\x1b[32m${s}\x1b[0m` : s),
    yellow: (s: string) => (useColor ? `\x1b[33m${s}\x1b[0m` : s),
    red: (s: string) => (useColor ? `\x1b[31m${s}\x1b[0m` : s),
  };

  const lines: string[] = [];
  lines.push(c.bold("Engram Memory Audit") + c.dim(" (offline, read-only)"));
  lines.push("");

  if (report.files_scanned === 0) {
    lines.push("No coding-agent memory files found.");
    lines.push(
      c.dim(
        "Pass an explicit path (`npx @engram-team/cli audit ./docs`) or run inside a repo with CLAUDE.md / AGENTS.md / .cursor/rules.",
      ),
    );
    return `${lines.join("\n")}\n`;
  }

  lines.push(c.bold("Sources scanned"));
  for (const s of report.scanned_sources) {
    lines.push(
      `  • ${s.path} ${c.dim(`[${s.adapter}]`)} — ${s.files_count} file(s), ~${s.tokens.toLocaleString("en-US")} tokens`,
    );
  }
  lines.push("");

  lines.push(c.bold("Bootstrap Token Tax"));
  lines.push(
    `  Static total:          ~${report.tokens.total_static_tokens.toLocaleString("en-US")} tokens / session`,
  );
  lines.push(
    `  Engram compact brief:  ~${report.tokens.estimated_engram_brief_tokens.toLocaleString("en-US")} tokens / session`,
  );
  if (report.tokens.estimated_savings_tokens > 0) {
    lines.push(
      `  Estimated savings:     ${c.green(`~${report.tokens.estimated_savings_tokens.toLocaleString("en-US")} tokens (-${report.tokens.estimated_savings_pct}%)`)}`,
    );
  } else {
    lines.push(
      `  Estimated savings:     ${c.dim("tiny corpus — flat files already fit easily in context")}`,
    );
  }
  lines.push("");

  lines.push(c.bold("Secret Exposure"));
  if (report.secrets.total_findings === 0) {
    lines.push(`  ${c.green("✓ 0 potential secrets detected")}`);
  } else {
    lines.push(
      `  ${c.red(`✗ ${report.secrets.total_findings} potential secret(s) in ${report.secrets.affected_files} file(s)`)} ${c.dim("(raw values never printed)")}`,
    );
    for (const f of report.secrets.findings) {
      const suffix = f.count > 1 ? ` (×${f.count})` : "";
      lines.push(`    - [${f.rule}] ${f.file}:${f.line}${suffix}`);
    }
  }
  lines.push("");

  lines.push(c.bold("Hygiene & Fragmentation"));
  if (report.cross_agent_fragmentation) {
    lines.push(
      `  ${c.yellow("!")} Cross-agent fragmentation detected: ${report.adapters_detected.join(", ")}`,
    );
  } else {
    lines.push(`  • Adapters detected: ${report.adapters_detected.join(", ")}`);
  }

  if (report.hygiene.oversized_files.length > 0) {
    lines.push(
      `  ${c.yellow("!")} ${report.hygiene.oversized_files.length} oversized file(s):`,
    );
    for (const f of report.hygiene.oversized_files) {
      lines.push(
        `    - ${f.file} (${f.lines} lines, ~${f.tokens} tokens — ${f.reason})`,
      );
    }
  }

  if (report.hygiene.duplicates.length > 0) {
    lines.push(
      `  ${c.yellow("!")} ${report.hygiene.duplicates.length} exact duplicate section(s):`,
    );
    for (const d of report.hygiene.duplicates) {
      lines.push(`    - "${d.title}" ×${d.count} (${d.files.join(", ")})`);
    }
  }

  if (
    !report.cross_agent_fragmentation &&
    report.hygiene.oversized_files.length === 0 &&
    report.hygiene.duplicates.length === 0
  ) {
    lines.push(`  ${c.green("✓ No oversized files or exact duplicates")}`);
  }

  lines.push("");
  lines.push(c.bold("Next steps"));
  lines.push(
    "  npx @engram-team/cli init                   # Set up local PGLite MCP (10s, zero Docker)",
  );
  if (report.scanned_sources[0]) {
    lines.push(
      `  npx @engram-team/cli import --source ${report.scanned_sources[0].path}`,
    );
  }
  lines.push("");
  return lines.join("\n");
}

export function formatAuditMarkdown(report: AuditReport): string {
  const lines: string[] = [
    "# Engram Memory Audit",
    "",
    "_Offline, read-only scan of coding-agent memory files._",
    "",
    "| Metric | Value |",
    "| --- | ---: |",
    `| Files scanned | ${report.files_scanned} |`,
    `| Adapters detected | ${report.adapters_detected.join(", ") || "none"} |`,
    `| Static bootstrap tokens | ${report.tokens.total_static_tokens} |`,
    `| Estimated Engram compact brief | ${report.tokens.estimated_engram_brief_tokens} |`,
    `| Estimated savings | ${report.tokens.estimated_savings_tokens} (${report.tokens.estimated_savings_pct}%) |`,
    `| Potential secrets found | ${report.secrets.total_findings} |`,
    `| Oversized files | ${report.hygiene.oversized_files.length} |`,
    `| Exact duplicates | ${report.hygiene.duplicates.length} |`,
    "",
  ];

  lines.push("## Secret Exposure");
  lines.push("");
  if (report.secrets.total_findings === 0) {
    lines.push("No potential secrets detected.");
  } else {
    lines.push("| Rule | File | Line | Count |");
    lines.push("| --- | --- | ---: | ---: |");
    for (const f of report.secrets.findings) {
      lines.push(`| \`${f.rule}\` | \`${f.file}\` | ${f.line} | ${f.count} |`);
    }
  }
  lines.push("");

  lines.push("## Hygiene & Fragmentation");
  lines.push("");
  if (report.cross_agent_fragmentation) {
    lines.push(
      `- **Cross-agent fragmentation:** memories split across ${report.adapters_detected.join(", ")}.`,
    );
  }
  for (const f of report.hygiene.oversized_files) {
    lines.push(
      `- **Oversized:** \`${f.file}\` (${f.lines} lines, ~${f.tokens} tokens — ${f.reason}).`,
    );
  }
  for (const d of report.hygiene.duplicates) {
    lines.push(
      `- **Duplicate:** "${d.title}" ×${d.count} in ${d.files.map((p) => `\`${p}\``).join(", ")}.`,
    );
  }
  if (
    !report.cross_agent_fragmentation &&
    report.hygiene.oversized_files.length === 0 &&
    report.hygiene.duplicates.length === 0
  ) {
    lines.push("- No hygiene issues detected.");
  }
  lines.push("");
  return lines.join("\n");
}

export function formatAuditJson(report: AuditReport): string {
  return `${JSON.stringify(report, null, 2)}\n`;
}
