import { existsSync, statSync } from "node:fs";
import { join } from "node:path";
import { isSeaRuntime } from "./storage/sea.js";

export interface ResolveCliInvocationOptions {
  /** Explicitly override CLI executable/command (skips PATH/SEA detection). */
  cliCommand?: string;
  /** Override PATH environment variable (useful for deterministic tests). */
  pathEnv?: string;
  /** Override Node platform (defaults to process.platform). */
  platform?: NodeJS.Platform;
  /** Override SEA runtime check (defaults to isSeaRuntime()). */
  isSea?: boolean;
  /** Override current executable path when running inside SEA (defaults to process.execPath). */
  execPath?: string;
}

export interface CliInvocation {
  command: string;
  argsPrefix: string[];
  shellPrefix: string;
  mode: "binary" | "npx";
}

function shellQuoteIfNeeded(value: string): string {
  if (/^[A-Za-z0-9_./:-]+$/.test(value)) {
    return value;
  }
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/**
 * Search `PATH` for a runnable `engram` executable so hooks and local MCP
 * configs can skip `npx` resolution overhead (~400–900ms per invocation).
 */
export function findEngramBinaryInPath(
  pathEnv: string = process.env["PATH"] ?? "",
  platform: NodeJS.Platform = process.platform,
): string | null {
  if (!pathEnv) return null;
  const sep = platform === "win32" ? ";" : ":";
  const candidates =
    platform === "win32"
      ? ["engram.exe", "engram.cmd", "engram.bat"]
      : ["engram"];

  for (const rawDir of pathEnv.split(sep)) {
    const dir = rawDir.trim();
    if (!dir) continue;
    for (const name of candidates) {
      const full = join(dir, name);
      if (!existsSync(full)) continue;
      try {
        const st = statSync(full);
        if (!st.isFile()) continue;
        if (platform !== "win32" && (st.mode & 0o111) === 0) continue;
        return full;
      } catch {
        // ignore unreadable entries
      }
    }
  }
  return null;
}

/**
 * Resolve how generated hooks and local MCP configs should invoke Engram:
 * 1. Explicit `cliCommand` override
 * 2. Standalone Node SEA binary (`engram` in PATH if installed, else `execPath`)
 * 3. Global `engram` binary found in `PATH`
 * 4. Fallback to `npx -y @engram-team/cli`
 */
export function resolveCliInvocation(
  opts: ResolveCliInvocationOptions = {},
): CliInvocation {
  if (opts.cliCommand) {
    return {
      command: opts.cliCommand,
      argsPrefix: [],
      shellPrefix: shellQuoteIfNeeded(opts.cliCommand),
      mode: "binary",
    };
  }

  const runningSea = opts.isSea ?? isSeaRuntime();
  const inPath = findEngramBinaryInPath(opts.pathEnv, opts.platform);

  if (runningSea) {
    if (inPath) {
      return {
        command: "engram",
        argsPrefix: [],
        shellPrefix: "engram",
        mode: "binary",
      };
    }
    const execPath = opts.execPath ?? process.execPath;
    return {
      command: execPath,
      argsPrefix: [],
      shellPrefix: shellQuoteIfNeeded(execPath),
      mode: "binary",
    };
  }

  if (inPath) {
    return {
      command: "engram",
      argsPrefix: [],
      shellPrefix: "engram",
      mode: "binary",
    };
  }

  return {
    command: "npx",
    argsPrefix: ["-y", "@engram-team/cli"],
    shellPrefix: "npx -y @engram-team/cli",
    mode: "npx",
  };
}
