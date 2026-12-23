import { EngramError, type SecretScanMode } from "./types.js";

export interface SecretFinding {
  rule: string;
  start: number;
  end: number;
  /** Replacement text used during redaction (never exposes the raw secret). */
  replacement: string;
}

interface SecretRule {
  name: string;
  pattern: RegExp;
  /** Optional custom matcher; returns replacement range/text when matched. */
  extract?: (match: RegExpExecArray) => {
    start: number;
    end: number;
    token: string;
    replacement: string;
  } | null;
}

const PLACEHOLDER_TOKENS = [
  "***",
  "<",
  ">",
  "your_",
  "example",
  "change_me",
  "changeme",
  "placeholder",
  "redacted",
  "dummy",
];

function isPlaceholder(value: string): boolean {
  const lower = value.toLowerCase();
  if (lower.includes("...")) return true;
  if (lower.includes("…")) return true;
  return PLACEHOLDER_TOKENS.some((marker) => lower.includes(marker));
}

const SECRET_RULES: readonly SecretRule[] = [
  {
    name: "private_key",
    pattern:
      /-----BEGIN (?:RSA |EC |DSA |OPENSSH |PGP )?PRIVATE KEY-----[\s\S]{16,8192}?-----END (?:RSA |EC |DSA |OPENSSH |PGP )?PRIVATE KEY-----/g,
  },
  {
    name: "aws_access_key",
    pattern: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g,
  },
  {
    name: "github_token",
    pattern:
      /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{30,}\b|\bgithub_pat_[A-Za-z0-9_]{22,}\b/g,
  },
  {
    name: "stripe_key",
    pattern: /\b(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{16,}\b/g,
  },
  {
    name: "slack_token",
    pattern: /\bxox[baprs]-[A-Za-z0-9-]{16,}\b/g,
  },
  {
    name: "openai_anthropic_key",
    pattern: /\bsk-(?:proj-|ant-[a-z0-9-]+-)?[A-Za-z0-9_-]{24,}\b/g,
  },
  {
    name: "engram_api_key",
    pattern: /\bsk_[A-Za-z0-9_-]{28,}\b/g,
  },
  {
    name: "resend_api_key",
    pattern: /\bre_[A-Za-z0-9_]{20,}\b/g,
  },
  {
    name: "database_url_with_password",
    pattern:
      /\b(postgres(?:ql)?|mysql|mariadb|mongodb(?:\+srv)?|rediss?):\/\/([^\s/:@]+):([^\s/@]+)@([^\s/]+)/gi,
    extract: (match) => {
      const scheme = match[1];
      const user = match[2];
      const password = match[3];
      const host = match[4];
      if (!scheme || !user || !password || !host) return null;
      if (isPlaceholder(password)) return null;
      // Ignore obvious local dev passwords like engram_admin_dev / engram_app_dev
      if (/^[a-z0-9_]+_dev$/i.test(password)) return null;
      const start = match.index;
      const end = start + match[0].length;
      return {
        start,
        end,
        token: password,
        replacement: `${scheme}://${user}:[REDACTED:database_url_with_password]@${host}`,
      };
    },
  },
  {
    name: "jwt_token",
    pattern:
      /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{16,}\b/g,
  },
];

/**
 * Scan text for likely secrets/credentials using linear, high-precision regexes.
 * Never returns raw secret values in findings.
 */
export function scanSecrets(text: string): SecretFinding[] {
  if (!text) return [];
  const findings: SecretFinding[] = [];

  for (const rule of SECRET_RULES) {
    rule.pattern.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = rule.pattern.exec(text)) !== null) {
      if (rule.extract) {
        const extracted = rule.extract(match);
        if (!extracted) continue;
        findings.push({
          rule: rule.name,
          start: extracted.start,
          end: extracted.end,
          replacement: extracted.replacement,
        });
        continue;
      }

      const token = match[0];
      if (isPlaceholder(token)) continue;
      findings.push({
        rule: rule.name,
        start: match.index,
        end: match.index + token.length,
        replacement: `[REDACTED:${rule.name}]`,
      });
    }
  }

  findings.sort((a, b) => {
    if (a.start !== b.start) return a.start - b.start;
    return b.end - a.end;
  });

  // Drop overlapping matches (earliest/longest wins).
  const merged: SecretFinding[] = [];
  for (const f of findings) {
    const prev = merged[merged.length - 1];
    if (prev && f.start < prev.end) continue;
    merged.push(f);
  }
  return merged;
}

/**
 * Replace detected secrets with deterministic redaction placeholders.
 */
export function redactSecrets(text: string): {
  text: string;
  rules: string[];
} {
  const findings = scanSecrets(text);
  if (findings.length === 0) {
    return { text, rules: [] };
  }

  let out = "";
  let cursor = 0;
  const rules = new Set<string>();
  for (const f of findings) {
    out += text.slice(cursor, f.start);
    out += f.replacement;
    cursor = f.end;
    rules.add(f.rule);
  }
  out += text.slice(cursor);
  return { text: out, rules: Array.from(rules) };
}

/**
 * Apply the workspace secret guardrail policy before embedding or persisting.
 * Never includes raw secret values in thrown errors or return metadata.
 */
export function applySecretGuardrail(
  mode: SecretScanMode,
  input: { title: string; content: string },
): { title: string; content: string; redactedRules: string[] } {
  if (mode === "off") {
    return { title: input.title, content: input.content, redactedRules: [] };
  }

  const titleFindings = scanSecrets(input.title);
  const contentFindings = scanSecrets(input.content);
  const rules = Array.from(
    new Set([...titleFindings, ...contentFindings].map((f) => f.rule)),
  );

  if (rules.length === 0) {
    return { title: input.title, content: input.content, redactedRules: [] };
  }

  if (mode === "block") {
    throw new EngramError(
      "secret_detected",
      `Potential secret detected (${rules.join(", ")}). Remove credentials or adjust workspace secret_scan_mode.`,
      422,
      { rules },
    );
  }

  const titleRedacted = redactSecrets(input.title);
  const contentRedacted = redactSecrets(input.content);
  return {
    title: titleRedacted.text,
    content: contentRedacted.text,
    redactedRules: Array.from(
      new Set([...titleRedacted.rules, ...contentRedacted.rules]),
    ),
  };
}
