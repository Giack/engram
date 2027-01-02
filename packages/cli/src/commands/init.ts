import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import {
  applyImportViaDb,
  applyImportViaMcp,
  planAgentImport,
  validateAgentImportPlan,
  type AdapterOption,
  type ImportApplyResult,
} from "@engram/core";
import { resolveCliInvocation, type CliInvocation } from "../cli-invocation.js";
import { openLocalStorage } from "../storage/local.js";
import { normalizeMcpUrl } from "../storage/mcp-client.js";

export type SingleInitClient =
  | "claude"
  | "cursor"
  | "codex"
  | "gemini"
  | "vscode"
  | "windsurf";
export type InitClient = SingleInitClient | "all";

export const ALL_INIT_CLIENTS: readonly SingleInitClient[] = [
  "claude",
  "cursor",
  "codex",
  "gemini",
  "vscode",
  "windsurf",
];

export function parseInitClients(raw?: string): SingleInitClient[] {
  if (!raw || raw === "all") return [...ALL_INIT_CLIENTS];
  const parts = raw
    .split(",")
    .map((p) => p.trim().toLowerCase())
    .filter(Boolean);
  if (parts.length === 0 || parts.includes("all")) return [...ALL_INIT_CLIENTS];
  const out: SingleInitClient[] = [];
  for (const part of parts) {
    if (!(ALL_INIT_CLIENTS as readonly string[]).includes(part)) {
      throw new Error(
        `Invalid --client: ${part}. Expected all or comma-separated list of: ${ALL_INIT_CLIENTS.join(", ")}.`,
      );
    }
    const client = part as SingleInitClient;
    if (!out.includes(client)) out.push(client);
  }
  return out;
}

export interface InitOptions {
  client?: InitClient | SingleInitClient[];
  cwd?: string;
  dataDir?: string;
  url?: string;
  /** Optional explicit token written into MCP config headers (avoid env/OAuth auto-injection). */
  apiKey?: string;
  /** Optional token used only when running `--import` in remote mode. */
  importApiKey?: string;
  importPath?: string;
  from?: AdapterOption;
  projectSlug?: string;
  skipUserLessons?: boolean;
  dryRun?: boolean;
  /** Explicit CLI command/binary override for local MCP configs. */
  cliCommand?: string;
  /** Override PATH used to detect a global `engram` binary. */
  pathEnv?: string;
}

export interface InitFileChange {
  path: string;
  action: "created" | "updated" | "would_write";
  serverConfig: Record<string, unknown>;
}

export interface InitResult {
  mode: "local" | "remote";
  dataDir?: string;
  files: InitFileChange[];
  codexSnippet?: string;
  windsurfSnippet?: string;
  importResult?: ImportApplyResult;
}

function buildServerConfig(opts: {
  mode: "local" | "remote";
  url?: string;
  apiKey?: string;
  dataDir?: string;
  invocation: CliInvocation;
}): Record<string, unknown> {
  if (opts.mode === "remote") {
    const endpoint = normalizeMcpUrl(opts.url!);
    const config: Record<string, unknown> = {
      type: "http",
      url: endpoint,
    };
    if (opts.apiKey) {
      config["headers"] = { Authorization: `Bearer ${opts.apiKey}` };
    }
    return config;
  }

  const args = [...opts.invocation.argsPrefix, "mcp"];
  if (opts.dataDir) {
    args.push("--data-dir", resolve(opts.dataDir));
  }
  return {
    command: opts.invocation.command,
    args,
  };
}

function buildCodexSnippet(opts: {
  mode: "local" | "remote";
  url?: string;
  apiKey?: string;
  dataDir?: string;
  invocation: CliInvocation;
}): string {
  if (opts.mode === "remote") {
    const endpoint = normalizeMcpUrl(opts.url!);
    if (opts.apiKey) {
      return `codex mcp add engram --url ${endpoint} --bearer-token-env-var ENGRAM_API_KEY`;
    }
    return `codex mcp add engram --url ${endpoint}`;
  }
  const extra = opts.dataDir ? ` --data-dir ${resolve(opts.dataDir)}` : "";
  return `codex mcp add engram -- ${opts.invocation.shellPrefix} mcp${extra}`;
}

function buildWindsurfSnippet(opts: {
  mode: "local" | "remote";
  url?: string;
  dataDir?: string;
  invocation: CliInvocation;
}): string {
  if (opts.mode === "remote") {
    const endpoint = normalizeMcpUrl(opts.url!);
    // Never echo raw Bearer API keys into terminal output.
    return JSON.stringify({
      mcpServers: {
        engram: {
          serverUrl: endpoint,
        },
      },
    });
  }
  const args = [...opts.invocation.argsPrefix, "mcp"];
  if (opts.dataDir) {
    args.push("--data-dir", resolve(opts.dataDir));
  }
  return JSON.stringify({
    mcpServers: {
      engram: {
        command: opts.invocation.command,
        args,
      },
    },
  });
}

function mergeMcpJson(
  filePath: string,
  serverConfig: Record<string, unknown>,
  dryRun: boolean,
  rootKey: "mcpServers" | "servers" = "mcpServers",
): InitFileChange {
  let existing: Record<string, unknown> = {};
  const existed = existsSync(filePath);
  if (existed) {
    const raw = readFileSync(filePath, "utf8").trim();
    if (raw) {
      const parsed = JSON.parse(raw) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        existing = parsed as Record<string, unknown>;
      } else {
        throw new Error(`Existing JSON at ${filePath} is not an object`);
      }
    }
  }

  const existingServers =
    existing[rootKey] &&
    typeof existing[rootKey] === "object" &&
    !Array.isArray(existing[rootKey])
      ? (existing[rootKey] as Record<string, unknown>)
      : {};

  const merged: Record<string, unknown> = {
    ...existing,
    [rootKey]: {
      ...existingServers,
      engram: serverConfig,
    },
  };

  if (dryRun) {
    return { path: filePath, action: "would_write", serverConfig };
  }

  mkdirSync(dirname(filePath), { recursive: true });
  writeFileSync(filePath, `${JSON.stringify(merged, null, 2)}\n`, "utf8");
  return {
    path: filePath,
    action: existed ? "updated" : "created",
    serverConfig,
  };
}

/**
 * Configure coding-agent MCP clients non-destructively and bootstrap local
 * PGLite storage (unless `--url` is passed for remote Team/Cloud mode).
 */
export async function runInit(opts: InitOptions = {}): Promise<InitResult> {
  const clients: SingleInitClient[] = Array.isArray(opts.client)
    ? opts.client
    : !opts.client || opts.client === "all"
      ? [...ALL_INIT_CLIENTS]
      : [opts.client];
  const has = (c: SingleInitClient) => clients.includes(c);
  const cwd = resolve(opts.cwd ?? process.cwd());
  const dryRun = Boolean(opts.dryRun);
  const mode: "local" | "remote" = opts.url ? "remote" : "local";

  const invocation = resolveCliInvocation({
    cliCommand: opts.cliCommand,
    pathEnv: opts.pathEnv,
  });

  const serverConfig = buildServerConfig({
    mode,
    url: opts.url,
    apiKey: opts.apiKey,
    dataDir: opts.dataDir,
    invocation,
  });

  const files: InitFileChange[] = [];
  if (has("claude")) {
    files.push(mergeMcpJson(join(cwd, ".mcp.json"), serverConfig, dryRun));
  }
  if (has("cursor")) {
    files.push(
      mergeMcpJson(join(cwd, ".cursor", "mcp.json"), serverConfig, dryRun),
    );
  }
  if (has("vscode")) {
    files.push(
      mergeMcpJson(
        join(cwd, ".vscode", "mcp.json"),
        serverConfig,
        dryRun,
        "servers",
      ),
    );
  }
  if (has("gemini")) {
    files.push(
      mergeMcpJson(join(cwd, ".gemini", "settings.json"), serverConfig, dryRun),
    );
  }

  const result: InitResult = {
    mode,
    files,
  };

  if (has("codex")) {
    result.codexSnippet = buildCodexSnippet({
      mode,
      url: opts.url,
      apiKey: opts.apiKey,
      dataDir: opts.dataDir,
      invocation,
    });
  }
  if (has("windsurf")) {
    result.windsurfSnippet = buildWindsurfSnippet({
      mode,
      url: opts.url,
      dataDir: opts.dataDir,
      invocation,
    });
  }

  if (mode === "local" && !dryRun) {
    const local = await openLocalStorage({ dataDir: opts.dataDir });
    try {
      result.dataDir = local.dataDir;
      if (opts.importPath) {
        const plan = planAgentImport(opts.from ?? "auto", {
          source: opts.importPath,
          projectSlug: opts.projectSlug,
        });
        const issues = validateAgentImportPlan(plan);
        if (issues.length > 0) {
          throw new Error(
            `Import plan validation failed:\n${issues.map((i) => `[${i.kind}#${i.index}] ${i.message}`).join("\n")}`,
          );
        }
        result.importResult = await applyImportViaDb(
          local.pool,
          local.auth,
          plan,
          { skipUserLessons: opts.skipUserLessons },
        );
      }
    } finally {
      await local.close();
    }
  } else if (mode === "remote" && !dryRun && opts.importPath) {
    const remoteKey = opts.importApiKey ?? opts.apiKey;
    if (!remoteKey) {
      throw new Error("--api-key or 'engram login' is required when importing in remote mode");
    }
    const plan = planAgentImport(opts.from ?? "auto", {
      source: opts.importPath,
      projectSlug: opts.projectSlug,
    });
    const issues = validateAgentImportPlan(plan);
    if (issues.length > 0) {
      throw new Error(
        `Import plan validation failed:\n${issues.map((i) => `[${i.kind}#${i.index}] ${i.message}`).join("\n")}`,
      );
    }
    result.importResult = await applyImportViaMcp(
      {
        url: opts.url!,
        apiKey: remoteKey,
        skipUserLessons: opts.skipUserLessons,
      },
      plan,
    );
  }

  return result;
}
