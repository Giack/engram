import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Pool } from "pg";
import { createApp } from "../apps/mcp/src/app.js";
import {
  createAdminPool,
  createAppPool,
  resetAndMigrate,
  seedFixtures,
  type SeedResult,
} from "./helpers/db.js";

async function rpc(
  app: ReturnType<typeof createApp>,
  token: string | null,
  method: string,
  params?: Record<string, unknown>,
  id: number | string = 1,
) {
  const res = await app.request("/mcp", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id,
      method,
      params,
    }),
  });
  const body = await res.json();
  return { status: res.status, body };
}

describe("MCP Streamable HTTP e2e", () => {
  let appPool: Pool;
  let adminPool: Pool;
  let seed: SeedResult;
  let app: ReturnType<typeof createApp>;

  beforeAll(async () => {
    await resetAndMigrate();
    adminPool = createAdminPool();
    appPool = createAppPool();
    seed = await seedFixtures(adminPool);
    app = createApp({ pool: appPool, skillsRoot: `${process.cwd()}/skills` });
  }, 60_000);

  afterAll(async () => {
    await appPool?.end();
    await adminPool?.end();
  });

  it("GET /health returns 200", async () => {
    const res = await app.request("/health");
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.ok).toBe(true);
  });

  it("GET /skills/shared-memory/SKILL.md serves markdown", async () => {
    const res = await app.request("/skills/shared-memory/SKILL.md");
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toMatch(/text\/markdown/);
    const text = await res.text();
    expect(text).toContain("name: shared-memory");
    expect(text).toContain("memory_get_brief");
  });

  it("401 on missing / invalid / revoked tokens", async () => {
    const missing = await rpc(app, null, "initialize");
    expect(missing.status).toBe(401);

    const invalid = await rpc(app, "eng_bogus_not_a_real_key", "initialize");
    expect(invalid.status).toBe(401);

    const revoked = await rpc(
      app,
      seed.keys.companyRevoked,
      "tools/list",
    );
    expect(revoked.status).toBe(401);
  });

  it("initialize advertises tools, resources, SEP-2640 skills", async () => {
    const { status, body } = await rpc(
      app,
      seed.keys.personalReadWrite,
      "initialize",
      {
        protocolVersion: "2026-07-28",
        capabilities: {},
        clientInfo: { name: "test", version: "0.0.1" },
      },
    );
    expect(status).toBe(200);
    expect(body.result.protocolVersion).toBe("2026-07-28");
    expect(body.result.capabilities.tools).toBeDefined();
    expect(body.result.capabilities.resources).toBeDefined();
    expect(
      body.result.capabilities.extensions["io.modelcontextprotocol/skills"],
    ).toBeDefined();
    expect(body.result.instructions).toContain("memory_get_brief");
  });

  it.each([
    "2025-11-25",
    "2025-06-18",
    "2025-03-26",
    "2024-11-05",
    "2026-07-28",
  ])(
    "initialize echoes supported protocolVersion %s",
    async (protocolVersion) => {
      const { status, body } = await rpc(
        app,
        seed.keys.personalReadWrite,
        "initialize",
        {
          protocolVersion,
          capabilities: {},
          clientInfo: { name: "test", version: "0.0.1" },
        },
      );
      expect(status).toBe(200);
      expect(body.result.protocolVersion).toBe(protocolVersion);
    },
  );

  it("initialize falls back to 2025-06-18 when protocolVersion is omitted", async () => {
    const { status, body } = await rpc(
      app,
      seed.keys.personalReadWrite,
      "initialize",
      {
        capabilities: {},
        clientInfo: { name: "test", version: "0.0.1" },
      },
    );
    expect(status).toBe(200);
    expect(body.result.protocolVersion).toBe("2025-06-18");
  });

  it("initialize falls back to 2025-06-18 when protocolVersion is unsupported", async () => {
    const { status, body } = await rpc(
      app,
      seed.keys.personalReadWrite,
      "initialize",
      {
        protocolVersion: "1999-01-01",
        capabilities: {},
        clientInfo: { name: "test", version: "0.0.1" },
      },
    );
    expect(status).toBe(200);
    expect(body.result.protocolVersion).toBe("2025-06-18");
  });

  it("DELETE /mcp returns 204 for Streamable HTTP session teardown", async () => {
    const res = await app.request("/mcp", { method: "DELETE" });
    expect(res.status).toBe(204);
    expect(await res.text()).toBe("");
  });

  it("tools/list returns all 8 tools with descriptions", async () => {
    const { status, body } = await rpc(
      app,
      seed.keys.personalReadWrite,
      "tools/list",
    );
    expect(status).toBe(200);
    const names = body.result.tools.map((t: { name: string }) => t.name);
    expect(names).toEqual(
      expect.arrayContaining([
        "memory_get_brief",
        "memory_search",
        "memory_get",
        "memory_upsert_context",
        "memory_save_lesson",
        "memory_archive",
        "project_list",
        "project_upsert",
      ]),
    );
    expect(names).not.toContain("memory_save_personal_lesson");
    expect(names).toHaveLength(8);
    for (const t of body.result.tools) {
      expect(t.description.length).toBeGreaterThan(20);
      expect(t.inputSchema.type).toBe("object");
    }
    const saveLesson = body.result.tools.find(
      (t: { name: string }) => t.name === "memory_save_lesson",
    );
    expect(saveLesson.inputSchema.properties.scope.enum).toEqual([
      "workspace",
      "user",
    ]);
  });

  it("tools/call memory_get_brief defaults to markdown; json format works", async () => {
    const md = await rpc(
      app,
      seed.keys.personalReadWrite,
      "tools/call",
      {
        name: "memory_get_brief",
        arguments: { project_slug: "ws_personal", max_tokens: 600 },
      },
    );
    expect(md.status).toBe(200);
    expect(md.body.result.isError).toBeFalsy();
    const mdText = md.body.result.content[0].text as string;
    expect(mdText.startsWith("# ws_personal")).toBe(true);
    expect(mdText).toContain("tokens=");

    const { status, body } = await rpc(
      app,
      seed.keys.personalReadWrite,
      "tools/call",
      {
        name: "memory_get_brief",
        arguments: {
          project_slug: "ws_personal",
          max_tokens: 600,
          format: "json",
        },
      },
    );
    expect(status).toBe(200);
    expect(body.result.isError).toBeFalsy();
    const payload = JSON.parse(body.result.content[0].text);
    expect(payload.project.slug).toBe("ws_personal");
    expect(payload.tokens_used).toBeLessThanOrEqual(600);
    expect(mdText.length).toBeLessThan(body.result.content[0].text.length);
  });

  it("tools/call memory_save_lesson scope=user respects RLS", async () => {
    const denied = await rpc(
      app,
      seed.keys.companyReadWriteNoUserWrite,
      "tools/call",
      {
        name: "memory_save_lesson",
        arguments: {
          title: "Should Fail Personal",
          content: "RLS must reject this personal lesson",
          tags: ["test"],
          source_agent: "mcp-http",
          scope: "user",
        },
      },
    );
    expect(denied.status).toBe(200);
    expect(denied.body.result.isError).toBe(true);

    const okSave = await rpc(
      app,
      seed.keys.personalReadWrite,
      "tools/call",
      {
        name: "memory_save_lesson",
        arguments: {
          title: "Personal Pref Via Scope",
          content: "Prefer compact briefs",
          tags: ["style"],
          source_agent: "mcp-http",
          scope: "user",
        },
      },
    );
    expect(okSave.status).toBe(200);
    expect(okSave.body.result.isError).toBeFalsy();
    const saved = JSON.parse(okSave.body.result.content[0].text);
    expect(saved.memory.scope).toBe("user");
  });

  it("tools/call project_list and project_upsert dispatch", async () => {
    const listed = await rpc(
      app,
      seed.keys.personalReadWrite,
      "tools/call",
      { name: "project_list", arguments: {} },
    );
    expect(listed.status).toBe(200);
    expect(listed.body.result.isError).toBeFalsy();
    const listPayload = JSON.parse(listed.body.result.content[0].text);
    expect(Array.isArray(listPayload.projects)).toBe(true);
    expect(listPayload.projects.some((p: { slug: string }) => p.slug === "ws_personal")).toBe(
      true,
    );

    const upserted = await rpc(
      app,
      seed.keys.personalReadWrite,
      "tools/call",
      {
        name: "project_upsert",
        arguments: {
          slug: "mcp-created",
          name: "MCP Created",
          default_tags: ["mcp"],
        },
      },
    );
    expect(upserted.status).toBe(200);
    expect(upserted.body.result.isError).toBeFalsy();
    const upsertPayload = JSON.parse(upserted.body.result.content[0].text);
    expect(upsertPayload.created).toBe(true);
    expect(upsertPayload.project.slug).toBe("mcp-created");
    expect(upsertPayload.project.default_tags).toEqual(["mcp"]);
  });

  it("skills/list and resources/read for skill://shared-memory/SKILL.md", async () => {
    const listed = await rpc(app, seed.keys.personalReadWrite, "skills/list");
    expect(listed.status).toBe(200);
    expect(listed.body.result.skills).toHaveLength(1);
    expect(listed.body.result.skills[0].uri).toBe(
      "skill://shared-memory/SKILL.md",
    );
    expect(listed.body.result.skills[0].frontmatter.name).toBe("shared-memory");

    const read = await rpc(app, seed.keys.personalReadWrite, "resources/read", {
      uri: "skill://shared-memory/SKILL.md",
    });
    expect(read.status).toBe(200);
    expect(read.body.result.contents[0].mimeType).toBe("text/markdown");
    expect(read.body.result.contents[0].text).toContain("memory_search");
    expect(read.body.result.contents[0].text).toContain("memory_get");
  });

  it("tools/call memory_get expands ids as markdown by default", async () => {
    const authBrief = await rpc(
      app,
      seed.keys.personalReadWrite,
      "tools/call",
      {
        name: "memory_upsert_context",
        arguments: {
          project_slug: "ws_personal",
          key: "decisions/log",
          title: "Decisions",
          content: "Decision body for memory_get MCP coverage.",
          tags: ["decisions"],
          source_agent: "mcp-http",
        },
      },
    );
    expect(authBrief.status).toBe(200);
    const upserted = JSON.parse(authBrief.body.result.content[0].text);
    const id = upserted.memory.id as string;

    const md = await rpc(app, seed.keys.personalReadWrite, "tools/call", {
      name: "memory_get",
      arguments: { ids: [id] },
    });
    expect(md.status).toBe(200);
    expect(md.body.result.isError).toBeFalsy();
    const mdText = md.body.result.content[0].text as string;
    expect(mdText.startsWith("memories=1")).toBe(true);
    expect(mdText).toContain("Decision body for memory_get MCP coverage.");
    // format=markdown omits structuredContent to avoid token doubling in MCP clients.
    expect(md.body.result.structuredContent).toBeUndefined();

    const json = await rpc(app, seed.keys.personalReadWrite, "tools/call", {
      name: "memory_get",
      arguments: { ids: [id], format: "json" },
    });
    const payload = JSON.parse(json.body.result.content[0].text);
    expect(payload.memories).toHaveLength(1);
    expect(payload.memories[0].content).toContain("memory_get MCP coverage");
    expect(json.body.result.structuredContent.memories[0].id).toBe(id);
    expect(json.body.result.structuredContent).toEqual(payload);
  });

  it("format=markdown omits structuredContent; format=json keeps it (brief)", async () => {
    const md = await rpc(app, seed.keys.personalReadWrite, "tools/call", {
      name: "memory_get_brief",
      arguments: { project_slug: "ws_personal", format: "markdown" },
    });
    expect(md.status).toBe(200);
    expect(md.body.result.isError).toBeFalsy();
    expect(typeof md.body.result.content[0].text).toBe("string");
    expect(md.body.result.structuredContent).toBeUndefined();

    const json = await rpc(app, seed.keys.personalReadWrite, "tools/call", {
      name: "memory_get_brief",
      arguments: { project_slug: "ws_personal", format: "json" },
    });
    expect(json.status).toBe(200);
    expect(json.body.result.isError).toBeFalsy();
    const payload = JSON.parse(json.body.result.content[0].text);
    expect(json.body.result.structuredContent).toEqual(payload);
    expect(payload.project.slug).toBe("ws_personal");
  });
});
