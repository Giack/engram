import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import {
  formatAuditJson,
  formatAuditMarkdown,
  formatAuditTerminal,
  runAudit,
  runCli,
} from "@engram-team/cli";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), `engram-audit-${prefix}-`));
  tempDirs.push(dir);
  return dir;
}

function writeRel(root: string, rel: string, content: string): void {
  const full = join(root, rel);
  mkdirSync(join(full, ".."), { recursive: true });
  writeFileSync(full, content, "utf8");
}

afterAll(() => {
  for (const dir of tempDirs) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("engram audit", () => {
  it("detects cross-agent fragmentation, secrets (without leaking values), oversized files, duplicates, and token savings", () => {
    const dir = makeTempDir("rich");

    const fakeAwsKey = ["AKIA", "9Z8X7W6V5U4T3S2R"].join("");
    const fakeStripeKey = ["sk_live_", "51H9xYzAbCdEfGhIjKlMnOpQr"].join("");
    const fakeDbUrl = `postgres://produser:Sup3rS3cretPass!@db.internal:5432/app`;

    const duplicatedRule = [
      "## Error Handling",
      "",
      "Always return structured error codes with HTTP status and avoid swallowing database errors in catch blocks.",
      "",
    ].join("\n");

    const fillerLines = Array.from(
      { length: 220 },
      (_, i) => `- Rule ${i + 1}: keep TypeScript strict mode enabled across every package and validate payloads with Zod schemas.`,
    ).join("\n");

    writeRel(
      dir,
      "CLAUDE.md",
      [
        "# Project Instructions",
        "",
        "## Status",
        "",
        "Shipping v0.6.0.",
        "",
        duplicatedRule,
        "## Secrets Mistake",
        "",
        `AWS key: ${fakeAwsKey}`,
        `Stripe key: ${fakeStripeKey}`,
        "",
        "## Conventions",
        "",
        fillerLines,
        "",
      ].join("\n"),
    );

    writeRel(
      dir,
      ".cursor/rules/backend.mdc",
      [
        "---",
        "description: Backend rules",
        "alwaysApply: true",
        "---",
        "",
        duplicatedRule,
        `Connection: ${fakeDbUrl}`,
        "",
      ].join("\n"),
    );

    writeRel(
      dir,
      "AGENTS.md",
      [
        "# Codex Agents",
        "",
        "## Conventions",
        "",
        fillerLines,
        "",
      ].join("\n"),
    );

    writeRel(
      dir,
      ".grok/instructions.md",
      "# Grok\n\nUse pnpm for all workspace scripts.\n",
    );

    const report = runAudit({ cwd: dir, cwdOnly: true });

    expect(report.files_scanned).toBe(4);
    expect(report.cross_agent_fragmentation).toBe(true);
    expect(report.adapters_detected).toContain("claude-code");
    expect(report.adapters_detected).toContain("cursor");
    expect(report.adapters_detected).toContain("codex");
    expect(report.adapters_detected).toContain("grok-build");

    // Token savings should be substantial on a multi-file bloated corpus
    expect(report.tokens.total_static_tokens).toBeGreaterThan(2000);
    expect(report.tokens.estimated_engram_brief_tokens).toBeLessThan(
      report.tokens.total_static_tokens,
    );
    expect(report.tokens.estimated_savings_pct).toBeGreaterThan(50);

    // Secrets detected with accurate rules
    const rules = new Set(report.secrets.findings.map((f) => f.rule));
    expect(rules.has("aws_access_key")).toBe(true);
    expect(rules.has("stripe_key")).toBe(true);
    expect(rules.has("database_url_with_password")).toBe(true);
    expect(report.secrets.affected_files).toBe(2);

    // Oversized files and duplicates flagged
    expect(
      report.hygiene.oversized_files.some((f) => f.file === "CLAUDE.md"),
    ).toBe(true);
    expect(
      report.hygiene.oversized_files.some((f) => f.file === "AGENTS.md"),
    ).toBe(true);
    expect(report.hygiene.duplicates.length).toBeGreaterThan(0);

    // CRITICAL: raw secret values MUST NEVER appear in any output format
    const terminal = formatAuditTerminal(report, { color: false });
    const markdown = formatAuditMarkdown(report);
    const json = formatAuditJson(report);

    for (const out of [terminal, markdown, json]) {
      expect(out).not.toContain(fakeAwsKey);
      expect(out).not.toContain(fakeStripeKey);
      expect(out).not.toContain("Sup3rS3cretPass!");
    }

    expect(terminal).toContain("Engram Memory Audit");
    expect(terminal).toContain("Bootstrap Token Tax");
    expect(terminal).toContain("Secret Exposure");
    expect(markdown).toContain("## Secret Exposure");
    expect(() => JSON.parse(json)).not.toThrow();
  });

  it("handles empty and tiny repos honestly without crashing", () => {
    const emptyDir = makeTempDir("empty");
    const emptyReport = runAudit({ cwd: emptyDir, cwdOnly: true });
    expect(emptyReport.files_scanned).toBe(0);
    expect(emptyReport.tokens.total_static_tokens).toBe(0);
    expect(emptyReport.secrets.total_findings).toBe(0);
    expect(formatAuditTerminal(emptyReport, { color: false })).toContain(
      "No coding-agent memory files found.",
    );

    const tinyDir = makeTempDir("tiny");
    writeRel(tinyDir, "CLAUDE.md", "# Tiny\n\nUse pnpm.\n");
    const tinyReport = runAudit({ cwd: tinyDir, cwdOnly: true });
    expect(tinyReport.files_scanned).toBe(1);
    expect(tinyReport.secrets.total_findings).toBe(0);
    expect(tinyReport.cross_agent_fragmentation).toBe(false);
    expect(formatAuditTerminal(tinyReport, { color: false })).toContain(
      "0 potential secrets detected",
    );
  });

  it("returns exit code 2 with --fail-on-secrets when secrets exist and 0 when clean", async () => {
    const dirtyDir = makeTempDir("dirty-cli");
    const fakeToken = ["ghp_", "1234567890abcdefghijklmnopqrstuvwxyz"].join("");
    writeRel(dirtyDir, "CLAUDE.md", `# Notes\n\nToken: ${fakeToken}\n`);

    const cleanDir = makeTempDir("clean-cli");
    writeRel(cleanDir, "CLAUDE.md", "# Notes\n\nUse TypeScript strict mode.\n");

    const chunks: string[] = [];
    const origWrite = process.stdout.write.bind(process.stdout);
    process.stdout.write = ((chunk: string | Uint8Array) => {
      chunks.push(typeof chunk === "string" ? chunk : chunk.toString());
      return true;
    }) as typeof process.stdout.write;

    try {
      const dirtyCode = await runCli([
        "audit",
        dirtyDir,
        "--cwd-only",
        "--fail-on-secrets",
        "--json",
      ]);
      expect(dirtyCode).toBe(2);

      const parsed = JSON.parse(chunks.join("")) as {
        secrets: { total_findings: number };
      };
      expect(parsed.secrets.total_findings).toBe(1);
      expect(chunks.join("")).not.toContain(fakeToken);

      chunks.length = 0;
      const cleanCode = await runCli([
        "audit",
        cleanDir,
        "--cwd-only",
        "--fail-on-secrets",
        "--markdown",
      ]);
      expect(cleanCode).toBe(0);
      expect(chunks.join("")).toContain("# Engram Memory Audit");
    } finally {
      process.stdout.write = origWrite;
    }
  });
});
