import {
  ADAPTER_NAMES,
  ENGRAM_VERSION,
  formatDriftJson,
  formatDriftMarkdown,
  formatDriftTerminal,
  isAdapterOption,
  normalizeCodePath,
  type AdapterOption,
  type ChangedCodeFile,
} from "@engram/core";
import {
  formatAuditJson,
  formatAuditMarkdown,
  formatAuditTerminal,
  runAudit,
} from "./commands/audit.js";
import { runCheckDrift } from "./commands/check-drift.js";
import {
  installHooks,
  parseHookTargets,
  runHookPostCommit,
  runHookPreCompact,
  runHookSessionStart,
  uninstallHooks,
} from "./commands/hooks.js";
import { runLogin, runLogout, runWhoami } from "./commands/login.js";
import { runCompileRules, type RulesTarget } from "./commands/compile-rules.js";
import { runExport } from "./commands/export.js";
import { runImport } from "./commands/import.js";
import { parseInitClients, runInit, type SingleInitClient } from "./commands/init.js";
import { runPush } from "./commands/push.js";
import { startStdioMcpServer } from "./stdio.js";
import { resolveRemoteAuth } from "./storage/credentials.js";
import { defaultCliSkillsRoot, openLocalStorage } from "./storage/local.js";

function usage(): string {
  return [
    `Engram CLI v${ENGRAM_VERSION} — local-first shared memory for coding agents`,
    ``,
    `Usage:`,
    `  engram <command> [options]`,
    ``,
    `Commands:`,
    `  login           Authenticate via OAuth 2.1 browser flow (no manual API key needed)`,
    `  logout          Remove stored OAuth credentials (~/.engram/credentials.json)`,
    `  whoami          Show active authentication status for a remote Engram endpoint`,
    `  audit           Audit agent memory files offline (token waste, leaked secrets, hygiene)`,
    `  check-drift     Flag code-grounded memories affected by git/PR changes`,
    `  hooks           Install or uninstall cross-tool LLM & Git hooks (claude, cursor, codex, gemini, copilot, windsurf, git)`,
    `  hook            Run a native hook handler (session-start | pre-compact | post-commit)`,
    `  mcp             Start stdio MCP server backed by local PGLite`,
    `  init            Configure Claude Code / Cursor / Codex / Gemini / VS Code / Windsurf and bootstrap local DB`,
    `  import          Import existing coding-agent memories (local PGLite or remote MCP)`,
    `  export          Export memories to Markdown with YAML frontmatter`,
    `  compile-rules   Generate compact CLAUDE.md / AGENTS.md / .cursor/rules/engram.mdc`,
    `  push            Push local PGLite memories to a remote Team / Cloud Engram server`,
    ``,
    `Common options:`,
    `  --data-dir <dir>        Override local PGLite data dir (default: ~/.engram/pgdata)`,
    `  --url <mcp-url>         Remote Engram MCP URL (or ENGRAM_URL env)`,
    `  --api-key <key>         Remote Bearer API key (or ENGRAM_API_KEY env; overrides stored OAuth)`,
    `  --no-open               Do not auto-open browser during login`,
    `  --all                   Apply logout to all stored endpoints`,
    `  -h, --help              Show help`,
    `  -v, --version           Show version`,
  ].join("\n");
}

function getFlagValue(argv: string[], idx: number, flag: string): string {
  const val = argv[idx];
  if (val === undefined) {
    throw new Error(`Missing value for ${flag}`);
  }
  return val;
}

function parseFlags(argv: string[]): {
  flags: Map<string, string | true>;
  positionals: string[];
} {
  const flags = new Map<string, string | true>();
  const positionals: string[] = [];

  for (let i = 0; i < argv.length; i++) {
    const token = argv[i]!;
    if (token === "--") continue;
    if (token === "-h" || token === "--help") {
      flags.set("help", true);
    } else if (token === "-v" || token === "--version") {
      flags.set("version", true);
    } else if (
      token === "--dry-run" ||
      token === "--skip-user-lessons" ||
      token === "--include-personal" ||
      token === "--json" ||
      token === "--markdown" ||
      token === "--cwd-only" ||
      token === "--fail-on-secrets" ||
      token === "--fail-on-drift" ||
      token === "--mark-stale" ||
      token === "--no-color" ||
      token === "--no-open" ||
      token === "--all"
    ) {
      flags.set(token.slice(2), true);
    } else if (token.startsWith("--")) {
      const eqIdx = token.indexOf("=");
      if (eqIdx !== -1) {
        flags.set(token.slice(2, eqIdx), token.slice(eqIdx + 1));
      } else {
        flags.set(token.slice(2), getFlagValue(argv, ++i, token));
      }
    } else {
      positionals.push(token);
    }
  }

  return { flags, positionals };
}

function strFlag(
  flags: Map<string, string | true>,
  name: string,
): string | undefined {
  const v = flags.get(name);
  return typeof v === "string" ? v : undefined;
}

function boolFlag(flags: Map<string, string | true>, name: string): boolean {
  return flags.get(name) === true;
}

function parseFromOption(raw: string | undefined): AdapterOption | undefined {
  if (!raw) return undefined;
  if (!isAdapterOption(raw)) {
    throw new Error(
      `Invalid --from adapter: ${raw}. Expected auto or one of: ${ADAPTER_NAMES.join(", ")}`,
    );
  }
  return raw;
}

function parseClient(raw: string | undefined): SingleInitClient[] | undefined {
  if (!raw) return undefined;
  return parseInitClients(raw);
}

function parseRulesTarget(raw: string | undefined): RulesTarget {
  if (raw === "claude" || raw === "codex" || raw === "cursor") {
    return raw;
  }
  throw new Error(`--target is required (claude | codex | cursor). Got: ${raw ?? "(missing)"}`);
}

export async function runCli(argv: string[]): Promise<number> {
  const cmd = argv[0];
  if (!cmd || cmd === "-h" || cmd === "--help") {
    console.log(usage());
    return 0;
  }
  if (cmd === "-v" || cmd === "--version") {
    console.log(ENGRAM_VERSION);
    return 0;
  }

  const { flags, positionals } = parseFlags(argv.slice(1));
  if (boolFlag(flags, "help")) {
    console.log(usage());
    return 0;
  }

  const dataDir = strFlag(flags, "data-dir");
  const url = strFlag(flags, "url") ?? process.env["ENGRAM_URL"]?.trim();
  const explicitApiKey =
    strFlag(flags, "api-key") ?? process.env["ENGRAM_API_KEY"]?.trim();
  const resolvedAuth =
    url && cmd !== "login" && cmd !== "logout" && cmd !== "whoami"
      ? await resolveRemoteAuth({ url, apiKey: explicitApiKey })
      : null;
  const apiKey = resolvedAuth?.token ?? explicitApiKey;

  switch (cmd) {
    case "login": {
      if (!url) {
        console.error("--url <mcp-url> (or ENGRAM_URL) is required for login");
        return 1;
      }
      const res = await runLogin({
        url,
        noOpen: boolFlag(flags, "no-open"),
        onAuthorizeUrl: (authUrl) => {
          console.log(`Opening browser for OAuth 2.1 login:\n  ${authUrl}\n`);
          console.log("Waiting for loopback callback...");
        },
      });
      console.log(
        `Authenticated with ${res.mcpUrl} (issuer: ${res.issuer})\n` +
          `  credentials: ${res.credentialsPath} (0600)\n` +
          `  projects visible: ${res.projectCount}\n` +
          `  expires at: ${res.expiresAt}`,
      );
      return 0;
    }

    case "logout": {
      const res = runLogout({
        url,
        all: boolFlag(flags, "all"),
      });
      if (res.removed.length === 0) {
        console.log("No stored OAuth credentials matched.");
      } else {
        console.log(
          `Removed credentials for: ${res.removed.join(", ")} (remaining=${res.remaining})`,
        );
      }
      return 0;
    }

    case "whoami": {
      const res = await runWhoami({
        url,
        apiKey: explicitApiKey,
      });
      if (boolFlag(flags, "json")) {
        process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
        return res.authenticated ? 0 : 1;
      }
      if (res.authenticated) {
        console.log(
          `Authenticated (${res.source}) -> ${res.mcpUrl}` +
            (res.projectCount !== undefined
              ? ` (${res.projectCount} project(s))`
              : "") +
            (res.expiresAt ? `\n  expires at: ${res.expiresAt}` : ""),
        );
        return 0;
      }
      console.log(
        res.mcpUrl
          ? `Not authenticated for ${res.mcpUrl}${res.expired ? " (stored token expired)" : ""}. Run: engram login --url ${res.mcpUrl}`
          : "Not authenticated. Run: engram login --url <mcp-url>",
      );
      return 1;
    }

    case "audit": {
      const sourceFlag = strFlag(flags, "source");
      const sources = [
        ...positionals,
        ...(sourceFlag ? [sourceFlag] : []),
      ];
      const maxBriefRaw = strFlag(flags, "max-brief-tokens");
      const maxBriefTokens = maxBriefRaw ? Number(maxBriefRaw) : undefined;
      if (
        maxBriefTokens !== undefined &&
        (!Number.isInteger(maxBriefTokens) || maxBriefTokens < 100)
      ) {
        throw new Error("--max-brief-tokens must be an integer >= 100");
      }

      const report = runAudit({
        sources: sources.length > 0 ? sources : undefined,
        from: parseFromOption(strFlag(flags, "from")),
        cwd: strFlag(flags, "cwd"),
        cwdOnly: boolFlag(flags, "cwd-only"),
        maxBriefTokens,
      });

      if (boolFlag(flags, "json")) {
        process.stdout.write(formatAuditJson(report));
      } else if (boolFlag(flags, "markdown")) {
        process.stdout.write(formatAuditMarkdown(report));
      } else {
        const color = boolFlag(flags, "no-color") ? false : undefined;
        process.stdout.write(formatAuditTerminal(report, { color }));
      }

      if (boolFlag(flags, "fail-on-secrets") && report.secrets.total_findings > 0) {
        return 2;
      }
      return 0;
    }

    case "check-drift": {
      const filesRaw = strFlag(flags, "files");
      const files: ChangedCodeFile[] | undefined = filesRaw
        ? filesRaw
            .split(",")
            .map((p) => p.trim())
            .filter(Boolean)
            .map((p) => ({
              path: normalizeCodePath(p),
              status: "modified" as const,
            }))
        : undefined;

      const baseRef = strFlag(flags, "base");
      const headRef = strFlag(flags, "head");
      const report = await runCheckDrift({
        baseRef,
        headRef,
        cwd: strFlag(flags, "cwd"),
        files,
        projectSlug: strFlag(flags, "project"),
        markStale: boolFlag(flags, "mark-stale"),
        dashboardUrl: strFlag(flags, "dashboard-url"),
        dataDir,
        url,
        apiKey,
      });

      if (boolFlag(flags, "json")) {
        process.stdout.write(formatDriftJson(report));
      } else if (boolFlag(flags, "markdown")) {
        process.stdout.write(
          formatDriftMarkdown(report, {
            dashboardUrl: strFlag(flags, "dashboard-url"),
            baseRef,
            headRef,
          }),
        );
      } else {
        const color = boolFlag(flags, "no-color") ? false : undefined;
        process.stdout.write(formatDriftTerminal(report, { color }));
      }

      if (
        boolFlag(flags, "fail-on-drift") &&
        report.drifted_memories.length > 0
      ) {
        return 2;
      }
      return 0;
    }

    case "hooks": {
      const action = positionals[0] ?? "install";
      if (action !== "install" && action !== "uninstall") {
        console.error(
          `Unknown hooks action: ${action}. Expected install or uninstall.`,
        );
        return 1;
      }
      const targets = parseHookTargets(strFlag(flags, "target"));

      const res =
        action === "install"
          ? installHooks({
              target: targets,
              cwd: strFlag(flags, "cwd"),
              projectSlug: strFlag(flags, "project"),
              dataDir,
              url,
              dryRun: boolFlag(flags, "dry-run"),
            })
          : uninstallHooks({
              target: targets,
              cwd: strFlag(flags, "cwd"),
              dryRun: boolFlag(flags, "dry-run"),
            });

      console.log(`Engram hooks ${res.action}:`);
      for (const c of res.changes) {
        const note = c.note ? ` (${c.note})` : "";
        console.log(`  [${c.target}] ${c.action}: ${c.path}${note}`);
      }
      if (action === "install" && url && !apiKey) {
        console.log(
          `\nTip: run 'npx @engram-team/cli login --url ${url}' once to authenticate hooks via OAuth 2.1 (no API key needed).`,
        );
      }
      return 0;
    }

    case "hook": {
      const event = positionals[0];
      const cwd = strFlag(flags, "cwd");
      const projectSlug = strFlag(flags, "project");
      if (url && !apiKey) {
        process.stderr.write(
          `[engram] --url set without ENGRAM_API_KEY or stored OAuth login (run 'engram login --url ${url}'); falling back to local PGLite\n`,
        );
      }
      if (event === "session-start") {
        const maxTokensRaw = strFlag(flags, "max-tokens");
        const maxTokens = maxTokensRaw ? Number(maxTokensRaw) : undefined;
        const res = await runHookSessionStart({
          cwd,
          projectSlug,
          maxTokens:
            maxTokens && Number.isInteger(maxTokens) && maxTokens >= 300
              ? maxTokens
              : undefined,
          dataDir,
          url,
          apiKey,
        });
        if (res.output) {
          process.stdout.write(res.output);
        }
        return 0;
      }
      if (event === "pre-compact") {
        await runHookPreCompact({
          cwd,
          projectSlug,
          dataDir,
          url,
          apiKey,
        });
        return 0;
      }
      if (event === "post-commit") {
        const res = await runHookPostCommit({
          cwd,
          projectSlug,
          markStale: boolFlag(flags, "mark-stale"),
          dataDir,
          url,
          apiKey,
        });
        if (res.output) {
          process.stderr.write(res.output);
        }
        return 0;
      }
      console.error(
        `Unknown hook event: ${event ?? "(missing)"}. Expected session-start, pre-compact, or post-commit.`,
      );
      return 1;
    }

    case "mcp": {
      const local = await openLocalStorage({
        dataDir,
        log: (msg) => process.stderr.write(`[engram-mcp] ${msg}\n`),
      });
      const server = startStdioMcpServer({
        pool: local.pool,
        auth: local.auth,
        skillsRoot: defaultCliSkillsRoot(),
        closePoolOnEnd: true,
      });

      const onSignal = () => {
        server.close();
      };
      process.once("SIGINT", onSignal);
      process.once("SIGTERM", onSignal);

      try {
        await server.done;
      } finally {
        process.removeListener("SIGINT", onSignal);
        process.removeListener("SIGTERM", onSignal);
      }
      return 0;
    }

    case "init": {
      const explicitInitKey = strFlag(flags, "api-key");
      const res = await runInit({
        client: parseClient(strFlag(flags, "client")),
        cwd: strFlag(flags, "cwd"),
        dataDir,
        url,
        apiKey: explicitInitKey,
        importApiKey: apiKey,
        importPath: strFlag(flags, "import"),
        from: parseFromOption(strFlag(flags, "from")),
        projectSlug: strFlag(flags, "project"),
        skipUserLessons: boolFlag(flags, "skip-user-lessons"),
        dryRun: boolFlag(flags, "dry-run"),
      });

      console.log(`Engram init (${res.mode} mode)`);
      if (res.dataDir) {
        console.log(`Local DB: ${res.dataDir}`);
      }
      for (const f of res.files) {
        console.log(`  ${f.action}: ${f.path}`);
      }
      if (res.codexSnippet) {
        console.log(`Codex: ${res.codexSnippet}`);
      }
      if (res.windsurfSnippet) {
        console.log(
          `Windsurf (~/.codeium/windsurf/mcp_config.json): ${res.windsurfSnippet}`,
        );
      }
      if (res.mode === "remote" && url && !apiKey) {
        console.log(
          `Tip: run 'npx @engram-team/cli login --url ${url}' once to authenticate hooks & CLI commands via OAuth 2.1 (no API key needed).`,
        );
      }
      if (res.importResult) {
        console.log(
          `Imported: ${res.importResult.projectsEnsured.length} project(s), ` +
            `${res.importResult.context.length} context item(s), ` +
            `${res.importResult.workspaceLessons.length} workspace lesson(s), ` +
            `${res.importResult.userLessons.length} user lesson(s)`,
        );
      }
      return 0;
    }

    case "import": {
      const source = strFlag(flags, "source");
      if (!source) {
        console.error("--source <path> is required for import");
        return 1;
      }
      const res = await runImport({
        source,
        from: parseFromOption(strFlag(flags, "from")),
        projectSlug: strFlag(flags, "project"),
        projectName: strFlag(flags, "project-name"),
        dryRun: boolFlag(flags, "dry-run"),
        skipUserLessons: boolFlag(flags, "skip-user-lessons"),
        dataDir,
        url,
        apiKey,
      });
      if (res.dryRunOutput) {
        console.log(res.dryRunOutput);
        return res.valid ? 0 : 1;
      }
      if (res.applyResult) {
        console.log(
          `Imported: ${res.applyResult.projectsEnsured.length} project(s), ` +
            `${res.applyResult.context.length} context item(s), ` +
            `${res.applyResult.workspaceLessons.length} workspace lesson(s), ` +
            `${res.applyResult.userLessons.length} user lesson(s) (skipped=${res.applyResult.skippedUserLessons})`,
        );
      }
      return 0;
    }

    case "export": {
      const outDir = strFlag(flags, "out");
      if (!outDir) {
        console.error("--out <dir> is required for export");
        return 1;
      }
      const manifest = await runExport({
        outDir,
        projectSlug: strFlag(flags, "project"),
        includePersonal: boolFlag(flags, "include-personal"),
        dataDir,
        url,
        apiKey,
      });
      console.log(
        `Exported to ${outDir}: ${manifest.counts.projects} project(s), ` +
          `${manifest.counts.project_contexts} context item(s), ` +
          `${manifest.counts.workspace_lessons} workspace lesson(s), ` +
          `${manifest.counts.user_lessons} user lesson(s)`,
      );
      return 0;
    }

    case "compile-rules": {
      const target = parseRulesTarget(strFlag(flags, "target"));
      const maxTokensRaw = strFlag(flags, "max-tokens");
      const maxTokens = maxTokensRaw ? Number(maxTokensRaw) : undefined;
      if (
        maxTokens !== undefined &&
        (!Number.isInteger(maxTokens) || maxTokens < 100)
      ) {
        throw new Error("--max-tokens must be an integer >= 100");
      }
      const res = await runCompileRules({
        target,
        projectSlug: strFlag(flags, "project"),
        outPath: strFlag(flags, "out"),
        cwd: strFlag(flags, "cwd"),
        maxTokens,
        dataDir,
        url,
        apiKey,
      });
      console.log(
        `Compiled ${res.target} rules -> ${res.outPath} (${res.itemsIncluded} item(s), ~${res.tokensEstimated} tokens)`,
      );
      return 0;
    }

    case "push": {
      if (!url) {
        console.error("--url <mcp-url> (or ENGRAM_URL) is required for push");
        return 1;
      }
      const res = await runPush({
        url,
        apiKey,
        projectSlug: strFlag(flags, "project"),
        skipUserLessons: boolFlag(flags, "skip-user-lessons"),
        dryRun: boolFlag(flags, "dry-run"),
        dataDir,
      });
      console.log(
        `${res.dryRun ? "Dry-run push" : "Pushed"} -> ${res.endpoint}: ` +
          `${res.projectsPushed} project(s), ` +
          `context created=${res.contextsCreated} revised=${res.contextsRevised} unchanged=${res.contextsUnchanged}, ` +
          `workspace lessons new=${res.workspaceLessonsNew} deduped=${res.workspaceLessonsDeduped}, ` +
          `user lessons new=${res.userLessonsNew} deduped=${res.userLessonsDeduped} skipped=${res.userLessonsSkipped}`,
      );
      return 0;
    }

    default:
      console.error(`Unknown command: ${cmd}\n\n${usage()}`);
      return 1;
  }
}
