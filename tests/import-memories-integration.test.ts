import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Pool } from "pg";
import { authenticateBearer, withTenantTx } from "@engram/core";
import { createApp } from "../apps/mcp/src/app.js";
import { planAgentImport } from "../scripts/lib/importers/index.js";
import {
  applyImportViaDb,
  applyImportViaMcp,
} from "../scripts/lib/importers/apply.js";
import {
  createAdminPool,
  createAppPool,
  resetAndMigrate,
  seedFixtures,
  type SeedResult,
} from "./helpers/db.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), `engram-int-${prefix}-`));
  tempDirs.push(dir);
  return dir;
}

function writeRel(root: string, rel: string, content: string): void {
  const full = join(root, rel);
  mkdirSync(join(full, ".."), { recursive: true });
  writeFileSync(full, content, "utf8");
}

describe("import-memories integration (real Postgres + MCP HTTP)", () => {
  let appPool: Pool;
  let adminPool: Pool;
  let seed: SeedResult;
  let mcpApp: ReturnType<typeof createApp>;

  beforeAll(async () => {
    await resetAndMigrate();
    adminPool = createAdminPool();
    appPool = createAppPool();
    seed = await seedFixtures(adminPool);
    mcpApp = createApp({ pool: appPool, oauth: null });
  }, 60_000);

  afterAll(async () => {
    await appPool?.end();
    await adminPool?.end();
    for (const dir of tempDirs) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("imports Claude Code memories via MCP HTTP twice with zero duplicates", async () => {
    const dir = makeTempDir("claude-mcp");
    writeRel(
      dir,
      "-Users-alice-Workspace-mcp-demo/memory/project_state.md",
      "---\nname: Project State\ntype: project\n---\nMVP deployed and healthy.\n",
    );
    writeRel(
      dir,
      "-Users-alice-Workspace-mcp-demo/memory/feedback_style.md",
      "---\nname: Code Style\ntype: feedback\n---\nPrefer small focused PRs.\n",
    );
    writeRel(
      dir,
      "-Users-alice-Workspace-mcp-demo/memory/user_prefs.md",
      "---\nname: User Prefs\ntype: user\n---\nKeep answers concise.\n",
    );

    const plan = planAgentImport("claude-code", { source: dir });
    const fetchImpl: typeof fetch = (input, init) => {
      const url = typeof input === "string" ? input : input.toString();
      return mcpApp.request(url, init);
    };

    const first = await applyImportViaMcp(
      {
        url: "http://engram.local/mcp",
        apiKey: seed.keys.personalWithUserWrite,
        fetchImpl,
      },
      plan,
    );
    expect(first.projectsEnsured).toEqual(["mcp-demo"]);
    expect(first.context.every((c) => c.created)).toBe(true);
    expect(first.workspaceLessons.every((l) => !l.deduped)).toBe(true);
    expect(first.userLessons.every((l) => !l.deduped)).toBe(true);
    expect(first.skippedUserLessons).toBe(0);

    const second = await applyImportViaMcp(
      {
        url: "http://engram.local/mcp",
        apiKey: seed.keys.personalWithUserWrite,
        fetchImpl,
      },
      plan,
    );
    expect(second.context.every((c) => !c.created && !c.revised)).toBe(true);
    expect(second.workspaceLessons.every((l) => l.deduped)).toBe(true);
    expect(second.userLessons.every((l) => l.deduped)).toBe(true);

    const auth = await authenticateBearer(
      appPool,
      `Bearer ${seed.keys.personalWithUserWrite}`,
    );
    const counts = await withTenantTx(appPool, auth, async (client) => {
      const revs = await client.query(
        `SELECT count(*)::int AS n FROM memory_revisions r
         JOIN memories m ON m.id = r.memory_id
         WHERE m.source_agent = 'import-claude-code'`,
      );
      return { revisions: revs.rows[0].n as number };
    });
    expect(counts.revisions).toBe(0);
  });

  it("imports Cursor rules via direct DB transport idempotently", async () => {
    const dir = makeTempDir("cursor-db");
    writeRel(
      dir,
      ".cursor/rules/api.mdc",
      "---\ndescription: API conventions\nalwaysApply: true\n---\nValidate inputs with Zod.\n",
    );

    const plan = planAgentImport("cursor", {
      source: dir,
      projectSlug: "cursor-db-demo",
    });
    const auth = await authenticateBearer(
      appPool,
      `Bearer ${seed.keys.personalWithUserWrite}`,
    );

    const first = await applyImportViaDb(appPool, auth, plan);
    expect(first.projectsEnsured).toEqual(["cursor-db-demo"]);
    expect(first.context).toHaveLength(1);
    expect(first.context[0]!.created).toBe(true);

    const second = await applyImportViaDb(appPool, auth, plan);
    expect(second.context[0]!.created).toBe(false);
    expect(second.context[0]!.revised).toBe(false);
  });

  it("enforces --skip-user-lessons when API key cannot write personal lessons", async () => {
    const dir = makeTempDir("skip-user");
    const codexDir = join(dir, ".codex");
    writeRel(codexDir, "AGENTS.md", "## Style\n\nUse strict TypeScript.\n");
    writeRel(
      codexDir,
      "memories/team.md",
      "---\ntitle: Team Rule\nscope: workspace\n---\nRebase before merge.\n",
    );

    const plan = planAgentImport("codex", { source: codexDir });
    const fetchImpl: typeof fetch = (input, init) => {
      const url = typeof input === "string" ? input : input.toString();
      return mcpApp.request(url, init);
    };

    // Without skipUserLessons: fails with actionable hint
    await expect(
      applyImportViaMcp(
        {
          url: "http://engram.local/mcp",
          apiKey: seed.keys.companyReadWriteNoUserWrite,
          fetchImpl,
          skipUserLessons: false,
        },
        plan,
      ),
    ).rejects.toThrow(/--skip-user-lessons/);

    // With skipUserLessons: succeeds cleanly
    const res = await applyImportViaMcp(
      {
        url: "http://engram.local/mcp",
        apiKey: seed.keys.companyReadWriteNoUserWrite,
        fetchImpl,
        skipUserLessons: true,
      },
      plan,
    );
    expect(res.workspaceLessons).toHaveLength(1);
    expect(res.userLessons).toEqual([]);
    expect(res.skippedUserLessons).toBe(1);
  });
});
