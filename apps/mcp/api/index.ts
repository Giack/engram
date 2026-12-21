/**
 * Vercel Functions entry when using api/ routing.
 * Node.js runtime (Fluid Compute) — not Edge.
 *
 * vercel.json rewrites all paths here while preserving the original URL so
 * Hono still sees /health, /mcp, /skills/...
 */
export { default } from "../src/index.js";
