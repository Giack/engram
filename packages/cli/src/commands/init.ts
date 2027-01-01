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
import { openLocalStorage } from "../storage/local.js";
import { normalizeMcpUrl } from "../storage/mcp-client.js";

export type InitClient = "claude" | "cursor" | "codex" | "all";

export interface InitOptions {
  client?: InitClient;
  cwd?: string;
  dataDir?: string;
  url?: string;
  apiKey?: string;
  importPath?: string;
  from?: AdapterOption;
  projectSlug?: string;
  skipUserLessons?: boolean;
  dryRun?: boolean;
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
  importResult?: ImportApplyResult;
}

function buildServerConfig(opts: {
  mode: "local" | "remote";
  url?: string;
  apiKey?: string;
  dataDir?: string;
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

  const args = ["-y", "@engram-team/cli", "mcp"];
  if (opts.dataDir) {
    args.push("--data-dir", resolve(opts.dataDir));
  }
  return {
    command: "npx",
    args,
  };
}

function buildCodexSnippet(opts: {
  mode: "local" | "remote";
  url?: string;
  apiKey?: string;
  dataDir?: string;
}): string {
  if (opts.mode === "remote") {
    const endpoint = normalizeMcpUrl(opts.url!);
    if (opts.apiKey) {
      return `codex mcp add engram --url ${endpoint} --bearer-token-env-var ENGRAM_API_KEY`;
    }
    return `codex mcp add engram --url ${endpoint}`;
  }
  const extra = opts.dataDir ? ` --data-dir ${resolve(opts.dataDir)}` : "";
  return `codex mcp add engram -- npx -y @engram-team/cli mcp${extra}`;
}

function mergeMcpJson(
  filePath: string,
  serverConfig: Record<string, unknown>,
  dryRun: boolean,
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
    existing["mcpServers"] &&
    typeof existing["mcpServers"] === "object" &&
    !Array.isArray(existing["mcpServers"])
      ? (existing["mcpServers"] as Record<string, unknown>)
      : {};

  const merged: Record<string, unknown> = {
    ...existing,
    mcpServers: {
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
  const client: InitClient = opts.client ?? "all";
  const cwd = resolve(opts.cwd ?? process.cwd());
  const dryRun = Boolean(opts.dryRun);
  const mode: "local" | "remote" = opts.url ? "remote" : "local";

  const serverConfig = buildServerConfig({
    mode,
    url: opts.url,
    apiKey: opts.apiKey,
    dataDir: opts.dataDir,
  });

  const files: InitFileChange[] = [];
  if (client === "claude" || client === "all") {
    files.push(mergeMcpJson(join(cwd, ".mcp.json"), serverConfig, dryRun));
  }
  if (client === "cursor" || client === "all") {
    files.push(
      mergeMcpJson(join(cwd, ".cursor", "mcp.json"), serverConfig, dryRun),
    );
  }

  const result: InitResult = {
    mode,
    files,
  };

  if (client === "codex" || client === "all") {
    result.codexSnippet = buildCodexSnippet({
      mode,
      url: opts.url,
      apiKey: opts.apiKey,
      dataDir: opts.dataDir,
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
    if (!opts.apiKey) {
      throw new Error("--api-key is required when importing in remote mode");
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
        apiKey: opts.apiKey,
        skipUserLessons: opts.skipUserLessons,
      },
      plan,
    );
  }

  return result;
}
