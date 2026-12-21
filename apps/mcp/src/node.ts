/**
 * Long-running Node HTTP server (Docker / local `pnpm dev:mcp`).
 * Zero hard dependencies on Vercel — uses Hono + @hono/node-server only.
 */
import { serve } from "@hono/node-server";
import app from "./index.js";
import { closePool } from "./pool.js";

const port = Number(process.env["PORT"] ?? 8787);
const host = process.env["HOST"] ?? "0.0.0.0";

const server = serve({ fetch: app.fetch, port, hostname: host }, (info) => {
  console.log(`engram mcp listening on http://${host}:${info.port}`);
});

let shuttingDown = false;

async function shutdown(signal: string): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`engram mcp received ${signal}, shutting down`);

  await new Promise<void>((resolve) => {
    server.close(() => resolve());
  });

  try {
    await closePool();
  } catch (err) {
    console.error("engram mcp pool close error", err);
  }

  process.exit(0);
}

process.on("SIGTERM", () => {
  void shutdown("SIGTERM");
});
process.on("SIGINT", () => {
  void shutdown("SIGINT");
});
