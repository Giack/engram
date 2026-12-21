/**
 * Vercel / Hono entrypoint — default-export the Hono app for Node.js Fluid Compute.
 * Local Docker / long-running process uses `src/node.ts` instead.
 */
import { createApp } from "./app.js";
import { getPool } from "./pool.js";
import { defaultSkillsRoot } from "./skills.js";

const app = createApp({
  pool: getPool(),
  skillsRoot: defaultSkillsRoot(),
});

export default app;
