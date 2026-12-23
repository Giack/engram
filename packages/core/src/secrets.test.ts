import { describe, expect, it } from "vitest";
import { EngramError } from "./types.js";
import {
  applySecretGuardrail,
  redactSecrets,
  scanSecrets,
} from "./secrets.js";

describe("secret guardrail", () => {
  it("detects common credential formats without leaking raw values", () => {
    const samples: { name: string; text: string }[] = [
      {
        name: "aws_access_key",
        text: `key=${"AKIA"}${"1234567890ABCDEF"}`,
      },
      {
        name: "github_token",
        text: `token ${"ghp"}${"_aBcDeFgHiJkLmNoPqRsTuVwXyZ0123456789"}`,
      },
      {
        name: "stripe_key",
        text: `STRIPE_SECRET_KEY=${"sk"}${"_live_"}${"51N9xAbCdEfGhIjKlMnOpQrStUv"}`,
      },
      {
        name: "slack_token",
        text: `SLACK=${"xoxb"}-${"1234567890"}-${"1234567890"}-${"AbCdEfGhIjKlMnOp"}`,
      },
      {
        name: "openai_anthropic_key",
        text: `OPENAI=${"sk"}${"-proj-"}${"AbCdEfGhIjKlMnOpQrStUvWxYz123456"}`,
      },
      {
        name: "engram_api_key",
        text: `Bearer ${"sk"}${"_AbCdEfGhIjKlMnOpQrStUvWxYz012345"}`,
      },
      {
        name: "resend_api_key",
        text: `RESEND_API_KEY=${"re"}${"_AbCdEfGhIjKlMnOpQrStUvWxYz"}`,
      },
      {
        name: "database_url_with_password",
        text: "DATABASE_URL=postgresql://admin:s3cr3tP4ss!@db.neon.tech/neondb",
      },
      {
        name: "jwt_token",
        text: `jwt=${"eyJ"}${"hbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9"}.${"eyJ"}${"zdWIiOiIxMjM0NTY3ODkwIiwibmFtZSI6IkFsaWNlIn0"}.${"dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk"}`,
      },
      {
        name: "private_key",
        text: `${"-----BEGIN "}RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEA1234567890abcdef\n${"-----END "}RSA PRIVATE KEY-----`,
      },
    ];

    for (const s of samples) {
      const findings = scanSecrets(s.text);
      expect(findings.map((f) => f.rule)).toContain(s.name);
    }
  });

  it("ignores obvious documentation placeholders and local *_dev DB passwords", () => {
    const clean = [
      "DATABASE_URL=postgres://engram_admin:engram_admin_dev@127.0.0.1:5432/engram",
      "DATABASE_APP_URL=postgres://user:YOUR_PASSWORD@host/db",
      "DATABASE_URL=postgres://user:<password>@host/db",
      "Use Authorization: Bearer sk_... from the dashboard",
      "Set RESEND_API_KEY=re_example_placeholder_key_value",
      "OPENAI_API_KEY=sk-proj-change_me_1234567890abcdef123456",
    ].join("\n");

    expect(scanSecrets(clean)).toEqual([]);
  });

  it("redacts only the password portion of database URLs", () => {
    const raw = "Connect to postgresql://appuser:Sup3rS3cret!@db.prod.internal:5432/main";
    const { text, rules } = redactSecrets(raw);
    expect(rules).toEqual(["database_url_with_password"]);
    expect(text).toBe(
      "Connect to postgresql://appuser:[REDACTED:database_url_with_password]@db.prod.internal:5432/main",
    );
    expect(text).not.toContain("Sup3rS3cret!");
  });

  it("enforces block, redact, and off modes without leaking raw secrets", () => {
    const secret = `${"ghp"}${"_Z9y8X7w6V5u4T3s2R1q0PoNmLkJiHgFeDcBa"}`;
    const input = {
      title: "Deploy note",
      content: `Export token ${secret}`,
    };

    // block throws 422 without the raw secret
    try {
      applySecretGuardrail("block", input);
      throw new Error("Expected secret_detected error");
    } catch (err) {
      expect(err).toBeInstanceOf(EngramError);
      const e = err as EngramError;
      expect(e.code).toBe("secret_detected");
      expect(e.status).toBe(422);
      expect(e.message).toContain("github_token");
      expect(e.message).not.toContain(secret);
      expect(JSON.stringify(e.causeDetail)).not.toContain(secret);
    }

    // redact replaces secret and returns rule names
    const redacted = applySecretGuardrail("redact", input);
    expect(redacted.redactedRules).toEqual(["github_token"]);
    expect(redacted.content).toBe("Export token [REDACTED:github_token]");
    expect(redacted.content).not.toContain(secret);

    // off leaves input unchanged
    const off = applySecretGuardrail("off", input);
    expect(off.redactedRules).toEqual([]);
    expect(off.content).toBe(input.content);
  });
});
