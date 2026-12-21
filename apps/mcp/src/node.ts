/**
 * Long-running Node HTTP server (Docker / local `pnpm dev:mcp`).
 */
import { serve } from "@hono/node-server";
import app from "./index.js";

const port = Number(process.env["PORT"] ?? 8787);
const host = process.env["HOST"] ?? "0.0.0.0";

serve({ fetch: app.fetch, port, hostname: host }, (info) => {
  console.log(`engram mcp listening on http://${host}:${info.port}`);
});
