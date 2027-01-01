/**
 * Full Docker Compose end-to-end suite (`pnpm test:e2e:docker`).
 *
 * Boots the real production Dockerfiles (`db` + `init-roles.sh` + `migrate` +
 * `engram-web` + `engram-mcp`), installs the packed standalone `@engram-team/cli`
 * tarball outside the monorepo, signs up a user, mints a 35-char `sk_…` API key,
 * and executes all fake-project CLI/hooks/drift/dashboard E2E scenarios.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runFakeProjectsCliE2e } from "../tests/helpers/cli-e2e-scenarios.js";

const ROOT = process.cwd();
const COMPOSE_FILE = join(ROOT, "docker-compose.e2e.yml");
const PROJECT_NAME = "engram-e2e";
const WEB_PORT = process.env["E2E_WEB_PORT"] ?? "13000";
const MCP_PORT = process.env["E2E_MCP_PORT"] ?? "18787";
const WEB_URL = `http://127.0.0.1:${WEB_PORT}`;
const MCP_BASE = `http://127.0.0.1:${MCP_PORT}`;
const MCP_URL = `${MCP_BASE}/mcp`;

function compose(args: string[], inherit = true): string {
  const fullArgs = ["compose", "-f", COMPOSE_FILE, "-p", PROJECT_NAME, ...args];
  if (inherit) {
    execFileSync("docker", fullArgs, { cwd: ROOT, stdio: "inherit" });
    return "";
  }
  return execFileSync("docker", fullArgs, {
    cwd: ROOT,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
}

function absorbCookies(map: Map<string, string>, res: Response): void {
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
    if (!val || raw.toLowerCase().includes("max-age=0")) map.delete(name);
    else map.set(name, val);
  }
}

function toCookieHeader(map: Map<string, string>): string {
  return Array.from(map.entries())
    .map(([k, v]) => `${k}=${v}`)
    .join("; ");
}

async function main(): Promise<void> {
  const tmpRoot = mkdtempSync(join(tmpdir(), "engram-docker-e2e-"));
  const packDir = join(tmpRoot, "pack");
  const installDir = join(tmpRoot, "install");
  let failed = false;

  try {
    console.log("[docker-e2e] building and packing standalone @engram-team/cli tarball...");
    execFileSync("pnpm", ["--filter", "@engram/core", "build"], {
      cwd: ROOT,
      stdio: "inherit",
    });
    execFileSync("pnpm", ["--filter", "@engram-team/cli", "build"], {
      cwd: ROOT,
      stdio: "inherit",
    });
    execFileSync("mkdir", ["-p", packDir, installDir]);
    execFileSync(
      "pnpm",
      ["--filter", "@engram-team/cli", "pack", "--pack-destination", packDir],
      { cwd: ROOT, stdio: "inherit" },
    );
    const tgz = readdirSync(packDir).find((f) => f.endsWith(".tgz"));
    assert.ok(tgz, "No .tgz produced by @engram-team/cli pack");
    execFileSync("npm", ["init", "-y"], { cwd: installDir, stdio: "ignore" });
    execFileSync("npm", ["install", "--omit=dev", join(packDir, tgz)], {
      cwd: installDir,
      stdio: "inherit",
    });
    const cliBin = join(installDir, "node_modules/.bin/engram");

    console.log("[docker-e2e] starting isolated Docker Compose stack...");
    compose(["down", "-v", "--remove-orphans"]);
    compose(["up", "-d", "--build", "--wait"]);

    console.log("[docker-e2e] verifying health & discovery endpoints...");
    for (const url of [
      `${MCP_BASE}/healthz`,
      `${MCP_BASE}/.well-known/oauth-protected-resource`,
      `${WEB_URL}/api/healthz`,
      `${WEB_URL}/.well-known/oauth-authorization-server`,
    ]) {
      const res = await fetch(url);
      assert.equal(res.status, 200, `Expected 200 from ${url}, got ${res.status}`);
    }

    console.log("[docker-e2e] signing up user and minting API key...");
    const cookies = new Map<string, string>();
    const signupRes = await fetch(`${WEB_URL}/api/auth/sign-up/email`, {
      method: "POST",
      headers: {
        origin: WEB_URL,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        name: "Docker E2E",
        email: "docker-e2e@engram.test",
        password: "Password123!",
      }),
    });
    assert.equal(
      signupRes.status,
      200,
      `Sign-up failed (${signupRes.status}): ${await signupRes.text()}`,
    );
    absorbCookies(cookies, signupRes);

    const cookieHeader = toCookieHeader(cookies);
    const wsRes = await fetch(`${WEB_URL}/api/workspace`, {
      headers: { cookie: cookieHeader },
    });
    assert.equal(wsRes.status, 200, `GET /api/workspace failed: ${wsRes.status}`);

    const keyRes = await fetch(`${WEB_URL}/api/api-keys`, {
      method: "POST",
      headers: {
        cookie: cookieHeader,
        origin: WEB_URL,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        name: "docker-e2e-key",
        permissions: ["read", "write"],
        allow_user_lessons_read: true,
        allow_user_lessons_write: true,
      }),
    });
    const keyText = await keyRes.text();
    assert.equal(
      keyRes.status,
      201,
      `Mint API key failed (${keyRes.status}): ${keyText}`,
    );
    const keyBody = JSON.parse(keyText) as { secret: string };
    assert.ok(
      keyBody.secret.startsWith("sk_") && keyBody.secret.length === 35,
      `Unexpected API key format (len=${keyBody.secret.length})`,
    );

    await runFakeProjectsCliE2e({
      mcpUrl: MCP_URL,
      webUrl: WEB_URL,
      apiKey: keyBody.secret,
      cookieHeader,
      cliBin,
      log: (msg) => console.log(`[docker-e2e] ${msg}`),
    });

    console.log("[docker-e2e] ALL CHECKS PASSED!");
  } catch (err) {
    failed = true;
    console.error("[docker-e2e] FAILED:", err);
    try {
      const logs = compose(["logs", "--tail=80"], false);
      console.error("[docker-e2e] container logs:\n" + logs);
    } catch {
      // ignore log collection errors
    }
  } finally {
    console.log("[docker-e2e] tearing down Docker Compose stack...");
    try {
      compose(["down", "-v", "--remove-orphans"]);
    } catch {
      // ignore teardown errors
    }
    rmSync(tmpRoot, { recursive: true, force: true });
  }

  if (failed) process.exit(1);
}

void main();
