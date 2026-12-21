import { serve } from "@hono/node-server";
import { Pool } from "pg";
import { createApp } from "./app.js";

const port = Number(process.env["PORT"] ?? 8787);
const host = process.env["HOST"] ?? "0.0.0.0";

const databaseUrl =
  process.env["DATABASE_APP_URL"] ?? process.env["DATABASE_URL"];

if (!databaseUrl) {
  console.error("DATABASE_APP_URL or DATABASE_URL is required");
  process.exit(1);
}

const pool = new Pool({
  connectionString: databaseUrl,
  max: 20,
  // Application role must not be superuser / bypassrls.
});

const app = createApp({ pool });

serve({ fetch: app.fetch, port, hostname: host }, (info) => {
  console.log(`engram mcp listening on http://${host}:${info.port}`);
});
