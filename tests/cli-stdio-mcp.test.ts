import { describe, expect, it } from "vitest";
import { PassThrough } from "node:stream";
import { resolve } from "node:path";
import { openLocalStorage, startStdioMcpServer } from "@engram-team/cli";

const MIGRATIONS_DIR = resolve(process.cwd(), "db/migrations");
const SKILLS_ROOT = resolve(process.cwd(), "skills");

async function runStdioSession(
  frames: string[],
): Promise<Array<Record<string, unknown>>> {
  const local = await openLocalStorage({
    inMemory: true,
    migrationsDir: MIGRATIONS_DIR,
  });
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough();

  let outBuf = "";
  stdout.on("data", (chunk) => {
    outBuf += chunk.toString("utf8");
  });

  const server = startStdioMcpServer({
    pool: local.pool,
    auth: local.auth,
    skillsRoot: SKILLS_ROOT,
    stdin,
    stdout,
    stderr,
    closePoolOnEnd: false,
  });

  try {
    for (const frame of frames) {
      stdin.write(`${frame}\n`);
    }
    stdin.end();
    await server.done;
  } finally {
    await local.close();
  }

  return outBuf
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean)
    .map((l) => JSON.parse(l) as Record<string, unknown>);
}

describe("CLI stdio MCP server", () => {
  it("handles initialize, notification, tools/list, tools/call, resources/read, and parse errors", async () => {
    const responses = await runStdioSession([
      JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: { protocolVersion: "2025-06-18" },
      }),
      // Notification produces NO stdout response
      JSON.stringify({
        jsonrpc: "2.0",
        method: "notifications/initialized",
      }),
      JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/list",
      }),
      JSON.stringify({
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: {
          name: "project_upsert",
          arguments: { slug: "stdio-demo", name: "Stdio Demo" },
        },
      }),
      JSON.stringify({
        jsonrpc: "2.0",
        id: 4,
        method: "tools/call",
        params: {
          name: "memory_upsert_context",
          arguments: {
            project_slug: "stdio-demo",
            key: "status/current",
            title: "Status",
            content: "Running over stdio MCP with PGLite.",
            tags: ["stdio"],
            source_agent: "claude-code",
          },
        },
      }),
      JSON.stringify({
        jsonrpc: "2.0",
        id: 5,
        method: "tools/call",
        params: {
          name: "memory_get_brief",
          arguments: { project_slug: "stdio-demo", format: "markdown" },
        },
      }),
      JSON.stringify({
        jsonrpc: "2.0",
        id: 6,
        method: "resources/read",
        params: { uri: "skill://shared-memory/SKILL.md" },
      }),
      "{not-valid-json",
    ]);

    // 7 responses (notification produced none)
    expect(responses).toHaveLength(7);

    // 1: initialize
    expect(responses[0]).toMatchObject({
      jsonrpc: "2.0",
      id: 1,
      result: {
        serverInfo: { name: "engram" },
      },
    });

    // 2: tools/list has all 8 tools
    const tools = (responses[1]?.result as { tools: Array<{ name: string }> }).tools;
    expect(tools).toHaveLength(8);
    expect(tools.map((t) => t.name)).toContain("memory_get_brief");

    // 3: project_upsert
    expect(
      (responses[2]?.result as { structuredContent: { project: { slug: string } } })
        .structuredContent.project.slug,
    ).toBe("stdio-demo");

    // 4: memory_upsert_context
    expect(
      (responses[3]?.result as { structuredContent: { created: boolean } })
        .structuredContent.created,
    ).toBe(true);

    // 5: memory_get_brief markdown
    const briefText = (
      responses[4]?.result as { content: Array<{ text: string }> }
    ).content[0]?.text;
    expect(briefText).toContain("stdio-demo");
    expect(briefText).toContain("Running over stdio MCP with PGLite.");

    // 6: resources/read SKILL.md
    const skillText = (
      responses[5]?.result as { contents: Array<{ text: string }> }
    ).contents[0]?.text;
    expect(skillText).toContain("shared-memory");

    // 7: parse error
    expect(responses[6]).toMatchObject({
      jsonrpc: "2.0",
      id: null,
      error: { code: -32700 },
    });
  });
});
