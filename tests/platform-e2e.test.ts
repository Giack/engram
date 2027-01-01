/**
 * Full-stack platform E2E test suite.
 *
 * Spawns REAL production builds of:
 *   - `apps/mcp` (`node apps/mcp/dist/node.js`, `AUTH_MODE=dual`)
 *   - `apps/web` (`next start`, Better Auth + OAuth 2.1 AS + Dashboard API)
 * against PostgreSQL (`engram_app` non-superuser RLS).
 *
 * Exercises every major user flow end-to-end:
 *   1. Health, RFC 8414 / RFC 9728 discovery, brand assets, billing 501, auth redirect
 *   2. Account sign-up & tenant isolation (Alice vs Bob)
 *   3. Dashboard REST CRUD, pinning, scoped API key minting & tenant isolation
 *   4. All 8 MCP tools + skills + progressive disclosure + RLS write boundary
 *   5. Full OAuth 2.1 flow: DCR → PKCE S256 → authorize → consent → token JWT → MCP
 *   6. Team workspaces: create org, invite, accept, shared vs private lessons,
 *      RBAC (403 on settings/archive/revoke), overlay toggle, workspace switcher,
 *      and leave (revokes workspace API key immediately)
 *   7. Importer CLI (`pnpm import-memories`) idempotency over live MCP HTTP
 */
import { createHash, randomBytes } from "node:crypto";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { runFakeProjectsCliE2e } from "./helpers/cli-e2e-scenarios.js";
import { ADMIN_URL, APP_URL, resetAndMigrate } from "./helpers/db.js";

const ROOT = process.cwd();
const MCP_ENTRY = join(ROOT, "apps/mcp/dist/node.js");
const WEB_BUILD_ID = join(ROOT, "apps/web/.next/BUILD_ID");
const CLI_BIN = join(ROOT, "packages/cli/dist/bin.js");
const HAS_BUILDS =
  existsSync(MCP_ENTRY) && existsSync(WEB_BUILD_ID) && existsSync(CLI_BIN);

async function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createServer();
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      if (!addr || typeof addr === "string") {
        srv.close(() => reject(new Error("Failed to get free port")));
        return;
      }
      const { port } = addr;
      srv.close((err) => (err ? reject(err) : resolve(port)));
    });
    srv.on("error", reject);
  });
}

async function waitForOk(
  url: string,
  timeoutMs = 30_000,
  label = url,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let lastErr: unknown = null;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url);
      if (res.ok) return;
      lastErr = new Error(`HTTP ${res.status}`);
    } catch (err) {
      lastErr = err;
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`Timed out waiting for ${label}: ${String(lastErr)}`);
}

async function stopChild(child: ChildProcess | null): Promise<void> {
  if (!child || child.exitCode !== null) return;
  child.kill("SIGTERM");
  await new Promise<void>((resolve) => {
    const timer = setTimeout(() => {
      if (child.exitCode === null) child.kill("SIGKILL");
      resolve();
    }, 5_000);
    child.once("exit", () => {
      clearTimeout(timer);
      resolve();
    });
  });
}

function base64Url(buf: Buffer): string {
  return buf.toString("base64url");
}

function sha256Base64Url(input: string): string {
  return createHash("sha256").update(input, "utf8").digest("base64url");
}

class CookieClient {
  private readonly cookies = new Map<string, string>();

  constructor(
    private readonly baseUrl: string,
    private readonly origin = baseUrl,
  ) {}

  private absorbCookies(res: Response): void {
    const setCookies =
      typeof res.headers.getSetCookie === "function"
        ? res.headers.getSetCookie()
        : [];
    for (const raw of setCookies) {
      const [pair] = raw.split(";");
      if (!pair) continue;
      const eq = pair.indexOf("=");
      if (eq === -1) continue;
      const name = pair.slice(0, eq).trim();
      const val = pair.slice(eq + 1).trim();
      if (!val || raw.toLowerCase().includes("max-age=0")) {
        this.cookies.delete(name);
      } else {
        this.cookies.set(name, val);
      }
    }
  }

  cookieHeader(): string {
    return Array.from(this.cookies.entries())
      .map(([k, v]) => `${k}=${v}`)
      .join("; ");
  }

  async fetch(path: string, init: RequestInit = {}): Promise<Response> {
    const url = path.startsWith("http") ? path : `${this.baseUrl}${path}`;
    const headers = new Headers(init.headers);
    const cookie = this.cookieHeader();
    if (cookie) headers.set("cookie", cookie);
    if (!headers.has("origin") && init.method && init.method !== "GET") {
      headers.set("origin", this.origin);
    }
    const res = await fetch(url, { ...init, headers });
    this.absorbCookies(res);
    return res;
  }

  async json<T = Record<string, unknown>>(
    path: string,
    init: RequestInit = {},
  ): Promise<{ status: number; data: T; res: Response }> {
    const headers = new Headers(init.headers);
    if (init.body && !headers.has("content-type")) {
      headers.set("content-type", "application/json");
    }
    const res = await this.fetch(path, { ...init, headers });
    const text = await res.text();
    const data = (text ? JSON.parse(text) : null) as T;
    return { status: res.status, data, res };
  }
}

async function runImporter(args: string[], env: Record<string, string>) {
  return new Promise<{ code: number; stdout: string; stderr: string }>(
    (resolve, reject) => {
      const child = spawn("pnpm", ["import-memories", "--", ...args], {
        cwd: ROOT,
        env: { ...process.env, ...env },
        stdio: ["ignore", "pipe", "pipe"],
      });
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (d) => {
        stdout += String(d);
      });
      child.stderr.on("data", (d) => {
        stderr += String(d);
      });
      child.on("error", reject);
      child.on("close", (code) => {
        resolve({ code: code ?? 1, stdout, stderr });
      });
    },
  );
}

describe.skipIf(!HAS_BUILDS)(
  "platform E2E (real apps/mcp + apps/web + Postgres RLS)",
  () => {
    let webPort = 0;
    let mcpPort = 0;
    let webUrl = "";
    let mcpUrl = "";
    let webProc: ChildProcess | null = null;
    let mcpProc: ChildProcess | null = null;
    let webLogs = "";
    let mcpLogs = "";

    const alice = () => aliceClient;
    const bob = () => bobClient;
    let aliceClient: CookieClient;
    let bobClient: CookieClient;

    let alicePersonalOrgId = "";
    let bobPersonalOrgId = "";
    let aliceWsOnlyKey = "";
    let alicePersonalWriteKey = "";
    let aliceProjectSlug = "e2e-app";

    async function mcpRpc(
      bearer: string | null,
      method: string,
      params?: Record<string, unknown>,
      id: number | null = 1,
    ) {
      const headers: Record<string, string> = {
        "content-type": "application/json",
      };
      if (bearer) headers["authorization"] = `Bearer ${bearer}`;
      const body: Record<string, unknown> = { jsonrpc: "2.0", method };
      if (id !== null) body["id"] = id;
      if (params !== undefined) body["params"] = params;
      const res = await fetch(`${mcpUrl}/mcp`, {
        method: "POST",
        headers,
        body: JSON.stringify(body),
      });
      const json = (await res.json().catch(() => null)) as Record<
        string,
        unknown
      > | null;
      return { status: res.status, headers: res.headers, json };
    }

    async function mcpToolCall(
      bearer: string,
      name: string,
      args: Record<string, unknown> = {},
    ) {
      const res = await mcpRpc(bearer, "tools/call", {
        name,
        arguments: args,
      });
      expect(res.status).toBe(200);
      const result = res.json?.["result"] as {
        isError?: boolean;
        content: { type: string; text: string }[];
        structuredContent?: Record<string, unknown>;
      };
      return result;
    }

    beforeAll(async () => {
      await resetAndMigrate();

      webPort = await getFreePort();
      mcpPort = await getFreePort();
      webUrl = `http://127.0.0.1:${webPort}`;
      mcpUrl = `http://127.0.0.1:${mcpPort}`;
      aliceClient = new CookieClient(webUrl);
      bobClient = new CookieClient(webUrl);

      const authSecret = "e2e-only-better-auth-secret-32chars-minimum!!";
      const commonDb = {
        DATABASE_URL: ADMIN_URL,
        DATABASE_APP_URL: APP_URL,
      };

      webProc = spawn(
        join(ROOT, "apps/web/node_modules/.bin/next"),
        ["start", "-H", "127.0.0.1", "-p", String(webPort)],
        {
          cwd: join(ROOT, "apps/web"),
          env: {
            ...process.env,
            ...commonDb,
            NODE_ENV: "production",
            BETTER_AUTH_SECRET: authSecret,
            BETTER_AUTH_URL: webUrl,
            NEXT_PUBLIC_APP_URL: webUrl,
            OAUTH_ISSUER: webUrl,
            MCP_RESOURCE_URL: `${mcpUrl}/mcp`,
            ALLOW_SIGNUPS: "true",
            ENGRAM_EDITION: "selfhosted",
          },
          stdio: ["ignore", "pipe", "pipe"],
        },
      );
      webProc.stdout?.on("data", (d) => {
        webLogs += String(d);
      });
      webProc.stderr?.on("data", (d) => {
        webLogs += String(d);
      });

      mcpProc = spawn(process.execPath, [MCP_ENTRY], {
        cwd: join(ROOT, "apps/mcp"),
        env: {
          ...process.env,
          ...commonDb,
          NODE_ENV: "production",
          HOST: "127.0.0.1",
          PORT: String(mcpPort),
          AUTH_MODE: "dual",
          OAUTH_ISSUER: webUrl,
          OAUTH_JWKS_URL: `${webUrl}/api/auth/jwks`,
          MCP_RESOURCE_URL: `${mcpUrl}/mcp`,
          ENGRAM_EDITION: "selfhosted",
        },
        stdio: ["ignore", "pipe", "pipe"],
      });
      mcpProc.stdout?.on("data", (d) => {
        mcpLogs += String(d);
      });
      mcpProc.stderr?.on("data", (d) => {
        mcpLogs += String(d);
      });

      try {
        await Promise.all([
          waitForOk(`${webUrl}/api/healthz`, 30_000, "apps/web /api/healthz"),
          waitForOk(`${mcpUrl}/healthz`, 30_000, "apps/mcp /healthz"),
        ]);
      } catch (err) {
        console.error("E2E web logs:\n", webLogs);
        console.error("E2E mcp logs:\n", mcpLogs);
        throw err;
      }
    }, 90_000);

    afterAll(async () => {
      await Promise.all([stopChild(webProc), stopChild(mcpProc)]);
    }, 30_000);

    it("1. Health, RFC 8414/9728 discovery, brand assets, billing 501, and auth guards", async () => {
      // MCP endpoints
      expect((await fetch(`${mcpUrl}/health`)).status).toBe(200);
      expect((await fetch(`${mcpUrl}/healthz`)).status).toBe(200);

      const prm = await fetch(`${mcpUrl}/.well-known/oauth-protected-resource`);
      expect(prm.status).toBe(200);
      const prmBody = (await prm.json()) as {
        resource: string;
        authorization_servers: string[];
      };
      expect(prmBody.resource).toBe(`${mcpUrl}/mcp`);
      expect(prmBody.authorization_servers).toEqual([webUrl]);

      const skillRes = await fetch(`${mcpUrl}/skills/shared-memory/SKILL.md`);
      expect(skillRes.status).toBe(200);
      expect(await skillRes.text()).toContain("shared-memory");

      const unauthMcp = await mcpRpc(null, "tools/list");
      expect(unauthMcp.status).toBe(401);
      expect(unauthMcp.headers.get("www-authenticate")).toContain(
        "oauth-protected-resource",
      );

      // Web endpoints
      expect((await fetch(`${webUrl}/api/healthz`)).status).toBe(200);

      const asMeta = await fetch(`${webUrl}/.well-known/oauth-authorization-server`);
      expect(asMeta.status).toBe(200);
      const asBody = (await asMeta.json()) as {
        issuer: string;
        authorization_endpoint: string;
        token_endpoint: string;
      };
      expect(asBody.issuer).toBe(webUrl);
      expect(asBody.authorization_endpoint).toContain("/oauth2/authorize");
      expect(asBody.token_endpoint).toContain("/oauth2/token");

      const jwks = await fetch(`${webUrl}/api/auth/jwks`);
      expect(jwks.status).toBe(200);

      const icon = await fetch(`${webUrl}/icon.svg`);
      expect(icon.status).toBe(200);
      expect(icon.headers.get("content-type")).toContain("svg");

      const og = await fetch(`${webUrl}/og-image.png`);
      expect(og.status).toBe(200);
      expect(og.headers.get("content-type")).toContain("png");

      const dashRedirect = await fetch(`${webUrl}/dashboard`, {
        redirect: "manual",
      });
      expect(dashRedirect.status).toBe(307);
      expect(dashRedirect.headers.get("location")).toContain(
        "/sign-in?next=%2Fdashboard",
      );

      const webhook = await fetch(`${webUrl}/api/billing/webhook`, {
        method: "POST",
        body: "{}",
      });
      expect(webhook.status).toBe(501);
      const webhookBody = (await webhook.json()) as { error: { code: string } };
      expect(webhookBody.error.code).toBe("billing_disabled");
    });

    it("2. Account sign-up creates isolated workspaces for Alice and Bob", async () => {
      const aSignup = await alice().json("/api/auth/sign-up/email", {
        method: "POST",
        body: JSON.stringify({
          name: "Alice E2E",
          email: "alice@e2e.test",
          password: "Password123!",
        }),
      });
      expect(aSignup.status).toBe(200);

      const bSignup = await bob().json("/api/auth/sign-up/email", {
        method: "POST",
        body: JSON.stringify({
          name: "Bob E2E",
          email: "bob@e2e.test",
          password: "Password123!",
        }),
      });
      expect(bSignup.status).toBe(200);

      const aWs = await alice().json<{
        workspace: { id: string; external_org_id: string };
        role: string;
      }>("/api/workspace");
      const bWs = await bob().json<{
        workspace: { id: string; external_org_id: string };
        role: string;
      }>("/api/workspace");

      expect(aWs.status).toBe(200);
      expect(bWs.status).toBe(200);
      expect(aWs.data.role).toBe("owner");
      expect(bWs.data.role).toBe("owner");
      expect(aWs.data.workspace.id).not.toBe(bWs.data.workspace.id);

      alicePersonalOrgId = aWs.data.workspace.external_org_id;
      bobPersonalOrgId = bWs.data.workspace.external_org_id;
    });

    it("3. Dashboard REST CRUD, pinning, scoped API keys, and tenant isolation", async () => {
      const proj = await alice().json<{ project: { slug: string } }>(
        "/api/projects",
        {
          method: "POST",
          body: JSON.stringify({
            slug: aliceProjectSlug,
            name: "E2E App",
            default_tags: ["e2e"],
          }),
        },
      );
      expect(proj.status).toBe(201);

      const ctx = await alice().json<{ memory: { id: string } }>(
        "/api/memories",
        {
          method: "POST",
          body: JSON.stringify({
            kind: "context",
            project_slug: aliceProjectSlug,
            key: "status/current",
            title: "Alice Initial Status",
            content: "Alice private alpha service running",
            tags: ["e2e", "core"],
            source_agent: "e2e-dashboard",
          }),
        },
      );
      expect(ctx.status).toBe(201);

      const wsLesson = await alice().json<{ memory: { id: string } }>(
        "/api/memories",
        {
          method: "POST",
          body: JSON.stringify({
            kind: "lesson",
            scope: "workspace",
            title: "Alice Workspace Rule",
            content: "Always check RLS policies in CI",
            tags: ["rls"],
            source_agent: "e2e-dashboard",
          }),
        },
      );
      expect(wsLesson.status).toBe(201);

      const userLesson = await alice().json<{ memory: { id: string } }>(
        "/api/memories",
        {
          method: "POST",
          body: JSON.stringify({
            kind: "lesson",
            scope: "user",
            title: "Alice Personal Pref",
            content: "Alice likes compact diffs",
            tags: ["style"],
            source_agent: "e2e-dashboard",
          }),
        },
      );
      expect(userLesson.status).toBe(201);

      // Pin Alice's workspace lesson
      const pinned = await alice().json<{ memory: { pinned: boolean } }>(
        `/api/memories/${wsLesson.data.memory.id}`,
        {
          method: "PATCH",
          body: JSON.stringify({ pinned: true }),
        },
      );
      expect(pinned.status).toBe(200);
      expect(pinned.data.memory.pinned).toBe(true);

      // Mint workspace-only API key & personal-write API key
      const wsKeyRes = await alice().json<{ secret: string }>("/api/api-keys", {
        method: "POST",
        body: JSON.stringify({
          name: "e2e-ws-only",
          permissions: ["read", "write"],
          allow_user_lessons_read: true,
          allow_user_lessons_write: false,
        }),
      });
      expect(wsKeyRes.status).toBe(201);
      aliceWsOnlyKey = wsKeyRes.data.secret;

      const pwKeyRes = await alice().json<{ secret: string }>("/api/api-keys", {
        method: "POST",
        body: JSON.stringify({
          name: "e2e-personal-write",
          permissions: ["read", "write"],
          allow_user_lessons_read: true,
          allow_user_lessons_write: true,
        }),
      });
      expect(pwKeyRes.status).toBe(201);
      alicePersonalWriteKey = pwKeyRes.data.secret;

      // Bob must not see Alice's project or memories
      const bobProjs = await bob().json<{ projects: { slug: string }[] }>(
        "/api/projects",
      );
      expect(bobProjs.data.projects.map((p) => p.slug)).not.toContain(
        aliceProjectSlug,
      );
      const bobMems = await bob().json<{ memories: { title: string }[] }>(
        "/api/memories",
      );
      expect(bobMems.data.memories).toEqual([]);
    });

    it("4. Full MCP Streamable HTTP flow (all 8 tools, skills, RLS, progressive disclosure)", async () => {
      const init = await mcpRpc(aliceWsOnlyKey, "initialize", {
        protocolVersion: "2025-06-18",
      });
      expect(init.status).toBe(200);
      expect((init.json?.["result"] as { serverInfo: { name: string } }).serverInfo.name).toBe(
        "engram",
      );

      expect((await mcpRpc(aliceWsOnlyKey, "ping")).status).toBe(200);

      const toolsRes = await mcpRpc(aliceWsOnlyKey, "tools/list");
      const toolNames = (
        toolsRes.json?.["result"] as { tools: { name: string }[] }
      ).tools
        .map((t) => t.name)
        .sort();
      expect(toolNames).toEqual([
        "memory_archive",
        "memory_get",
        "memory_get_brief",
        "memory_save_lesson",
        "memory_search",
        "memory_upsert_context",
        "project_list",
        "project_upsert",
      ]);

      const skills = await mcpRpc(aliceWsOnlyKey, "skills/list");
      expect(skills.status).toBe(200);
      const resList = await mcpRpc(aliceWsOnlyKey, "resources/list");
      expect(resList.status).toBe(200);
      const resRead = await mcpRpc(aliceWsOnlyKey, "resources/read", {
        uri: "skill://shared-memory/SKILL.md",
      });
      expect(
        (resRead.json?.["result"] as { contents: { text: string }[] })
          .contents[0]?.text,
      ).toContain("Engram");

      // project_list + project_upsert
      const listed = await mcpToolCall(aliceWsOnlyKey, "project_list");
      expect(
        (listed.structuredContent?.["projects"] as { slug: string }[]).map(
          (p) => p.slug,
        ),
      ).toContain(aliceProjectSlug);

      await mcpToolCall(aliceWsOnlyKey, "project_upsert", {
        slug: "e2e-mcp-proj",
        name: "E2E MCP Project",
      });

      // memory_upsert_context: handoff + extra architectural decision (indexed in compact brief)
      await mcpToolCall(aliceWsOnlyKey, "memory_upsert_context", {
        project_slug: aliceProjectSlug,
        key: "handoff/latest",
        title: "Latest Handoff",
        content: "Next step is verifying OAuth consent flow.",
        tags: ["handoff"],
        source_agent: "e2e-mcp",
      });
      const archRes = await mcpToolCall(aliceWsOnlyKey, "memory_upsert_context", {
        project_slug: aliceProjectSlug,
        key: "arch/notes",
        title: "Architecture Notes",
        content: "Stateless Hono MCP + Next.js OAuth 2.1 AS + Postgres RLS.",
        tags: ["arch"],
        source_agent: "e2e-mcp",
      });
      const archId = (archRes.structuredContent?.["memory"] as { id: string }).id;

      // memory_save_lesson: workspace succeeds; user rejected on ws-only key, allowed on personal-write key
      const wsSave = await mcpToolCall(aliceWsOnlyKey, "memory_save_lesson", {
        scope: "workspace",
        title: "MCP Workspace Lesson",
        content: "Use transaction-local set_config for PgBouncer safety.",
        tags: ["postgres"],
        source_agent: "e2e-mcp",
      });
      expect(wsSave.isError).toBeFalsy();

      const deniedUserSave = await mcpToolCall(
        aliceWsOnlyKey,
        "memory_save_lesson",
        {
          scope: "user",
          title: "Should Be Blocked",
          content: "RLS must reject this",
          tags: ["rls"],
          source_agent: "e2e-mcp",
        },
      );
      expect(deniedUserSave.isError).toBe(true);
      expect(deniedUserSave.content[0]?.text).toContain("rls_violation");

      const allowedUserSave = await mcpToolCall(
        alicePersonalWriteKey,
        "memory_save_lesson",
        {
          scope: "user",
          title: "MCP User Lesson",
          content: "Prefer concise status updates.",
          tags: ["style"],
          source_agent: "e2e-mcp",
        },
      );
      expect(allowedUserSave.isError).toBeFalsy();

      // memory_get_brief compact markdown + memory_get Layer 2 expansion
      const briefMd = await mcpToolCall(aliceWsOnlyKey, "memory_get_brief", {
        project_slug: aliceProjectSlug,
        detail: "compact",
        format: "markdown",
      });
      expect(briefMd.content[0]?.text).toContain("Alice Initial Status");
      expect(briefMd.content[0]?.text).toContain("Latest Handoff");
      expect(briefMd.content[0]?.text).toContain(archId);

      const expanded = await mcpToolCall(aliceWsOnlyKey, "memory_get", {
        ids: [archId],
        format: "markdown",
      });
      expect(expanded.content[0]?.text).toContain(
        "Stateless Hono MCP + Next.js OAuth 2.1 AS",
      );

      // memory_search + memory_archive
      const searchRes = await mcpToolCall(aliceWsOnlyKey, "memory_search", {
        query: "PgBouncer",
        scopes: ["workspace"],
      });
      expect(
        (searchRes.structuredContent?.["hits"] as { title: string }[]).map(
          (h) => h.title,
        ),
      ).toContain("MCP Workspace Lesson");

      const archived = await mcpToolCall(aliceWsOnlyKey, "memory_archive", {
        memory_id: archId,
      });
      expect(
        (archived.structuredContent?.["memory"] as { status: string }).status,
      ).toBe("archived");
    });

    it("5. OAuth 2.1 full E2E: DCR → PKCE S256 → authorize → consent → JWT → MCP", async () => {
      const redirectUri = "http://127.0.0.1:43210/callback";
      const regRes = await fetch(`${webUrl}/api/auth/oauth2/register`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          client_name: "E2E MCP Client",
          redirect_uris: [redirectUri],
          token_endpoint_auth_method: "none",
          grant_types: ["authorization_code", "refresh_token"],
          response_types: ["code"],
          scope: "openid offline_access read write",
        }),
      });
      expect(regRes.status).toBe(201);
      const client = (await regRes.json()) as { client_id: string };
      expect(client.client_id).toBeTruthy();

      const verifier = base64Url(randomBytes(32));
      const challenge = sha256Base64Url(verifier);
      const state = base64Url(randomBytes(16));

      const authzParams = new URLSearchParams({
        response_type: "code",
        client_id: client.client_id,
        redirect_uri: redirectUri,
        scope: "openid offline_access read write",
        state,
        code_challenge: challenge,
        code_challenge_method: "S256",
        resource: `${mcpUrl}/mcp`,
      });

      const authzRes = await alice().fetch(
        `/api/auth/oauth2/authorize?${authzParams.toString()}`,
        { redirect: "manual" },
      );
      let consentLoc: string | null = null;
      if (authzRes.status === 302) {
        consentLoc = authzRes.headers.get("location");
      } else {
        expect(authzRes.status).toBe(200);
        const body = (await authzRes.json()) as {
          redirect?: boolean;
          url?: string;
        };
        expect(body.redirect).toBe(true);
        consentLoc = body.url ?? null;
      }
      expect(consentLoc).toContain("/consent");

      const consentUrl = new URL(consentLoc!, webUrl);
      const oauthQuery = consentUrl.search.replace(/^\?/, "");

      const consentRes = await alice().json<{ redirect: boolean; url: string }>(
        "/api/auth/oauth2/consent",
        {
          method: "POST",
          body: JSON.stringify({
            accept: true,
            scope: "openid offline_access read write",
            oauth_query: oauthQuery,
          }),
        },
      );
      expect(consentRes.status).toBe(200);
      expect(consentRes.data.redirect).toBe(true);

      const callbackUrl = new URL(consentRes.data.url);
      expect(`${callbackUrl.origin}${callbackUrl.pathname}`).toBe(redirectUri);
      expect(callbackUrl.searchParams.get("state")).toBe(state);
      const code = callbackUrl.searchParams.get("code");
      expect(code).toBeTruthy();

      const tokenRes = await fetch(`${webUrl}/api/auth/oauth2/token`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "authorization_code",
          code: code!,
          redirect_uri: redirectUri,
          client_id: client.client_id,
          code_verifier: verifier,
          resource: `${mcpUrl}/mcp`,
        }).toString(),
      });
      expect(tokenRes.status).toBe(200);
      const tokens = (await tokenRes.json()) as { access_token: string };
      expect(tokens.access_token.split(".")).toHaveLength(3);

      // Access token works on MCP
      const oauthProjects = await mcpToolCall(
        tokens.access_token,
        "project_list",
      );
      expect(oauthProjects.isError).toBeFalsy();
      expect(
        (
          oauthProjects.structuredContent?.["projects"] as { slug: string }[]
        ).map((p) => p.slug),
      ).toContain(aliceProjectSlug);

      const oauthBrief = await mcpToolCall(
        tokens.access_token,
        "memory_get_brief",
        { project_slug: aliceProjectSlug },
      );
      expect(oauthBrief.isError).toBeFalsy();

      // Personal lesson writes remain disabled on OAuth tokens via RLS
      const deniedOauthUserWrite = await mcpToolCall(
        tokens.access_token,
        "memory_save_lesson",
        {
          scope: "user",
          title: "OAuth User Write Denied",
          content: "Must fail via RLS",
          tags: ["oauth"],
          source_agent: "e2e-oauth",
        },
      );
      expect(deniedOauthUserWrite.isError).toBe(true);
      expect(deniedOauthUserWrite.content[0]?.text).toContain("rls_violation");

      // Bundled CLI remote hook works using ONLY stored OAuth JWT (no ENGRAM_API_KEY)
      const cliBin = join(ROOT, "packages/cli/dist/bin.js");
      if (existsSync(cliBin)) {
        const tmpCredDir = mkdtempSync(join(tmpdir(), "engram-e2e-oauth-cli-"));
        const credsFile = join(tmpCredDir, "credentials.json");
        try {
          writeFileSync(
            credsFile,
            JSON.stringify({
              default_url: `${mcpUrl}/mcp`,
              endpoints: {
                [`${mcpUrl}/mcp`]: {
                  mcp_url: `${mcpUrl}/mcp`,
                  issuer: webUrl,
                  token_endpoint: `${webUrl}/api/auth/oauth2/token`,
                  client_id: client.client_id,
                  access_token: tokens.access_token,
                  expires_at: Date.now() + 3600_000,
                  updated_at: new Date().toISOString(),
                },
              },
            }),
            { encoding: "utf8", mode: 0o600 },
          );
          const envWithoutKey = { ...process.env };
          delete envWithoutKey["ENGRAM_API_KEY"];
          const cliRes = spawnSync(
            process.execPath,
            [
              cliBin,
              "hook",
              "session-start",
              "--project",
              aliceProjectSlug,
              "--url",
              `${mcpUrl}/mcp`,
            ],
            {
              env: {
                ...envWithoutKey,
                ENGRAM_CREDENTIALS_PATH: credsFile,
              },
              encoding: "utf8",
            },
          );
          expect(cliRes.status, cliRes.stderr).toBe(0);
          expect(cliRes.stdout).toContain(`# ${aliceProjectSlug}`);
        } finally {
          rmSync(tmpCredDir, { recursive: true, force: true });
        }
      }
    });

    it("6. Team workspaces E2E: create, invite, accept, sharing, RBAC, overlay, switch, leave", async () => {
      // Alice creates shared team org (becomes active org for Alice)
      const createOrg = await alice().json<{ id: string; slug: string }>(
        "/api/auth/organization/create",
        {
          method: "POST",
          body: JSON.stringify({
            name: "E2E Team",
            slug: "e2e-team",
          }),
        },
      );
      expect(createOrg.status).toBe(200);
      const teamOrgId = createOrg.data.id;

      // Alice invites Bob as member
      const invite = await alice().json<{ id: string }>(
        "/api/auth/organization/invite-member",
        {
          method: "POST",
          body: JSON.stringify({
            email: "bob@e2e.test",
            role: "member",
          }),
        },
      );
      expect(invite.status).toBe(200);
      const invitationId = invite.data.id;

      // Bob inspects and accepts invitation (becomes active org for Bob)
      const invDetails = await bob().json<{ organizationSlug: string }>(
        `/api/auth/organization/get-invitation?id=${encodeURIComponent(invitationId)}`,
      );
      expect(invDetails.status).toBe(200);
      expect(invDetails.data.organizationSlug).toBe("e2e-team");

      const accepted = await bob().json(
        "/api/auth/organization/accept-invitation",
        {
          method: "POST",
          body: JSON.stringify({ invitationId }),
        },
      );
      expect(accepted.status).toBe(200);

      // Verify both see team org with proper roles
      const aliceTeamWs = await alice().json<{ role: string; workspace: { slug: string } }>(
        "/api/workspace",
      );
      const bobTeamWs = await bob().json<{ role: string; workspace: { slug: string } }>(
        "/api/workspace",
      );
      expect(aliceTeamWs.data.role).toBe("owner");
      expect(bobTeamWs.data.role).toBe("member");
      expect(aliceTeamWs.data.workspace.slug).toBe("e2e-team");
      expect(bobTeamWs.data.workspace.slug).toBe("e2e-team");

      // Alice creates shared project, context, workspace lesson, and Alice team API key
      await alice().json("/api/projects", {
        method: "POST",
        body: JSON.stringify({ slug: "team-svc", name: "Team Service" }),
      });
      await alice().json("/api/memories", {
        method: "POST",
        body: JSON.stringify({
          kind: "context",
          project_slug: "team-svc",
          key: "status/current",
          title: "Shared Team Status",
          content: "Team service operational",
          tags: ["team"],
          source_agent: "e2e",
        }),
      });
      await alice().json("/api/memories", {
        method: "POST",
        body: JSON.stringify({
          kind: "lesson",
          scope: "workspace",
          title: "Shared Team Playbook",
          content: "Use feature flags for rollouts",
          tags: ["team"],
          source_agent: "e2e",
        }),
      });
      const aliceTeamKey = await alice().json<{
        api_key: { id: string };
        secret: string;
      }>("/api/api-keys", {
        method: "POST",
        body: JSON.stringify({ name: "alice-team-key" }),
      });
      expect(aliceTeamKey.status).toBe(201);

      // Bob creates a personal lesson
      await bob().json("/api/memories", {
        method: "POST",
        body: JSON.stringify({
          kind: "lesson",
          scope: "user",
          title: "Bob Private Secret Pref",
          content: "Bob uses vim bindings",
          tags: ["editor"],
          source_agent: "e2e",
        }),
      });

      // Sharing vs privacy check
      const bobTeamMems = await bob().json<{ memories: { title: string }[] }>(
        "/api/memories",
      );
      const bobTitles = bobTeamMems.data.memories.map((m) => m.title);
      expect(bobTitles).toContain("Shared Team Status");
      expect(bobTitles).toContain("Shared Team Playbook");
      expect(bobTitles).toContain("Bob Private Secret Pref");
      expect(bobTitles).not.toContain("Alice Personal Pref");

      const aliceTeamMems = await alice().json<{ memories: { title: string }[] }>(
        "/api/memories",
      );
      const aliceTitles = aliceTeamMems.data.memories.map((m) => m.title);
      expect(aliceTitles).toContain("Alice Personal Pref");
      expect(aliceTitles).not.toContain("Bob Private Secret Pref");

      // RBAC checks: Bob (member) gets 403 on settings, archive, revoking Alice's key
      expect(
        (
          await bob().json("/api/workspace", {
            method: "PATCH",
            body: JSON.stringify({ allow_personal_lessons_overlay: false }),
          })
        ).status,
      ).toBe(403);
      expect(
        (
          await bob().json("/api/projects/team-svc/archive", {
            method: "POST",
            body: JSON.stringify({ archived: true }),
          })
        ).status,
      ).toBe(403);
      expect(
        (
          await bob().json(`/api/api-keys/${aliceTeamKey.data.api_key.id}`, {
            method: "DELETE",
          })
        ).status,
      ).toBe(403);

      // Bob only sees own API keys
      const bobTeamKey = await bob().json<{
        api_key: { id: string };
        secret: string;
      }>("/api/api-keys", {
        method: "POST",
        body: JSON.stringify({ name: "bob-team-key" }),
      });
      expect(bobTeamKey.status).toBe(201);
      const bobKeysList = await bob().json<{ api_keys: { id: string }[] }>(
        "/api/api-keys",
      );
      expect(bobKeysList.data.api_keys.map((k) => k.id)).toEqual([
        bobTeamKey.data.api_key.id,
      ]);

      // Alice disables personal lessons overlay → Bob's user lessons hidden
      expect(
        (
          await alice().json("/api/workspace", {
            method: "PATCH",
            body: JSON.stringify({ allow_personal_lessons_overlay: false }),
          })
        ).status,
      ).toBe(200);
      const bobUserHidden = await bob().json<{ memories: { title: string }[] }>(
        "/api/memories?scopes=user",
      );
      expect(bobUserHidden.data.memories).toEqual([]);

      // Re-enable overlay → Bob sees own lesson again
      expect(
        (
          await alice().json("/api/workspace", {
            method: "PATCH",
            body: JSON.stringify({ allow_personal_lessons_overlay: true }),
          })
        ).status,
      ).toBe(200);
      const bobUserRestored = await bob().json<{
        memories: { title: string }[];
      }>("/api/memories?scopes=user");
      expect(bobUserRestored.data.memories.map((m) => m.title)).toContain(
        "Bob Private Secret Pref",
      );

      // Switch active org back to personal, then back to team
      expect(
        (
          await bob().json("/api/auth/organization/set-active", {
            method: "POST",
            body: JSON.stringify({ organizationId: bobPersonalOrgId }),
          })
        ).status,
      ).toBe(200);
      const bobPersonalNow = await bob().json<{ role: string }>("/api/workspace");
      expect(bobPersonalNow.data.role).toBe("owner");

      expect(
        (
          await bob().json("/api/auth/organization/set-active", {
            method: "POST",
            body: JSON.stringify({ organizationId: teamOrgId }),
          })
        ).status,
      ).toBe(200);

      // Bob's team API key works on MCP before leaving
      expect(
        (await mcpRpc(bobTeamKey.data.secret, "ping")).status,
      ).toBe(200);

      // Bob leaves team workspace → team API key immediately revoked + fallback to personal org
      const left = await bob().json<{
        left: boolean;
        next_organization_id: string | null;
      }>("/api/workspace/leave", { method: "POST" });
      expect(left.status).toBe(200);
      expect(left.data.left).toBe(true);
      expect(left.data.next_organization_id).toBe(bobPersonalOrgId);

      expect(
        (await mcpRpc(bobTeamKey.data.secret, "ping")).status,
      ).toBe(401);

      const bobAfterLeave = await bob().json<{
        workspace: { external_org_id: string };
      }>("/api/workspace");
      expect(bobAfterLeave.data.workspace.external_org_id).toBe(
        bobPersonalOrgId,
      );

      // Restore Alice to personal org for clarity
      await alice().json("/api/auth/organization/set-active", {
        method: "POST",
        body: JSON.stringify({ organizationId: alicePersonalOrgId }),
      });
    });

    it("7. Importer CLI imports markdown fixture twice idempotently over live MCP HTTP", async () => {
      const env = {
        ENGRAM_URL: `${mcpUrl}/mcp`,
        ENGRAM_API_KEY: alicePersonalWriteKey,
      };
      const args = [
        "--from",
        "markdown",
        "--source",
        join(ROOT, "tests/fixtures/markdown-context"),
      ];

      const run1 = await runImporter(args, env);
      expect(run1.code, `${run1.stdout}\n${run1.stderr}`).toBe(0);

      const after1 = await mcpToolCall(alicePersonalWriteKey, "project_list");
      const count1 = (
        after1.structuredContent?.["projects"] as { slug: string }[]
      ).length;

      const run2 = await runImporter(args, env);
      expect(run2.code, `${run2.stdout}\n${run2.stderr}`).toBe(0);

      const after2 = await mcpToolCall(alicePersonalWriteKey, "project_list");
      const count2 = (
        after2.structuredContent?.["projects"] as { slug: string }[]
      ).length;
      expect(count2).toBe(count1);
    });

    it("8. Bundled CLI E2E against live apps/mcp + apps/web on fake git projects", async () => {
      await runFakeProjectsCliE2e({
        mcpUrl: `${mcpUrl}/mcp`,
        webUrl,
        apiKey: alicePersonalWriteKey,
        cookieHeader: alice().cookieHeader(),
        cliBin: CLI_BIN,
      });
    });
  },
);
