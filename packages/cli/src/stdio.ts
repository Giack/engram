import { createInterface } from "node:readline";
import {
  embeddingProviderFromEnv,
  handleJsonRpc,
  type AuthContext,
  type DbPool,
  type EmbeddingProvider,
  type JsonRpcRequest,
  type SkillMarkdownReader,
} from "@engram/core";
import { defaultCliSkillsRoot } from "./storage/local.js";
import { isSeaRuntime, loadSeaSkillMarkdown } from "./storage/sea.js";

export interface StdioMcpServerOptions {
  pool: DbPool;
  auth: AuthContext;
  skillsRoot?: string;
  readSkillMarkdown?: SkillMarkdownReader;
  embeddings?: EmbeddingProvider | null;
  stdin?: NodeJS.ReadableStream;
  stdout?: NodeJS.WritableStream;
  stderr?: NodeJS.WritableStream;
  /** If true, close `pool` when `stdin` ends (default: false for caller control). */
  closePoolOnEnd?: boolean;
}

export interface StdioMcpServerHandle {
  /** Resolves when stdin closes and all in-flight JSON-RPC requests finish. */
  done: Promise<void>;
  /** Stops listening on stdin. */
  close: () => void;
}

/**
 * Run Engram's shared JSON-RPC MCP engine over newline-delimited stdio.
 *
 * Strictly reserves `stdout` for JSON-RPC response frames. Diagnostics go to `stderr`.
 */
export function startStdioMcpServer(
  opts: StdioMcpServerOptions,
): StdioMcpServerHandle {
  const stdin = opts.stdin ?? process.stdin;
  const stdout = opts.stdout ?? process.stdout;
  const stderr = opts.stderr ?? process.stderr;
  const skillsRoot = opts.skillsRoot ?? defaultCliSkillsRoot();
  const readSkillMarkdown: SkillMarkdownReader | undefined =
    opts.readSkillMarkdown ??
    (isSeaRuntime()
      ? () => {
          const md = loadSeaSkillMarkdown();
          if (!md) {
            throw new Error("Embedded SEA SKILL.md asset missing");
          }
          return md;
        }
      : undefined);
  const embeddings =
    opts.embeddings !== undefined
      ? opts.embeddings
      : embeddingProviderFromEnv();

  const rl = createInterface({
    input: stdin,
    crlfDelay: Infinity,
    terminal: false,
  });

  // Serialize frame processing to preserve ordered responses and cleanly drain on EOF.
  let queue: Promise<void> = Promise.resolve();
  let closed = false;

  const writeResponse = (payload: unknown): void => {
    if (closed) return;
    stdout.write(`${JSON.stringify(payload)}\n`);
  };

  const logErr = (msg: string): void => {
    stderr.write(`[engram-mcp] ${msg}\n`);
  };

  rl.on("line", (rawLine) => {
    const line = rawLine.trim();
    if (!line) return;

    queue = queue.then(async () => {
      let body: unknown;
      try {
        body = JSON.parse(line);
      } catch {
        writeResponse({
          jsonrpc: "2.0",
          id: null,
          error: { code: -32700, message: "Parse error" },
        });
        return;
      }

      if (
        !body ||
        typeof body !== "object" ||
        Array.isArray(body)
      ) {
        writeResponse({
          jsonrpc: "2.0",
          id: null,
          error: { code: -32600, message: "Invalid Request" },
        });
        return;
      }

      try {
        const result = await handleJsonRpc(
          body as JsonRpcRequest,
          undefined,
          {
            pool: opts.pool,
            preAuthenticatedAuth: opts.auth,
            skillsRoot,
            readSkillMarkdown,
            embeddings,
            rateLimiter: null,
            quotas: null,
          },
        );
        if (result.response !== null) {
          writeResponse(result.response);
        }
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        logErr(`Unhandled error: ${message}`);
        const reqId = (body as { id?: string | number | null }).id ?? null;
        writeResponse({
          jsonrpc: "2.0",
          id: reqId,
          error: { code: -32603, message },
        });
      }
    });
  });

  const done = new Promise<void>((resolve) => {
    rl.once("close", async () => {
      try {
        await queue;
      } finally {
        closed = true;
        if (opts.closePoolOnEnd) {
          await opts.pool.end().catch((err) => {
            logErr(
              `Error closing pool: ${err instanceof Error ? err.message : String(err)}`,
            );
          });
        }
        resolve();
      }
    });
  });

  return {
    done,
    close: () => {
      rl.close();
    },
  };
}
