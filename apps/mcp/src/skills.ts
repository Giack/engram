import { createHash } from "node:crypto";
import { readFileSync, existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const SKILL_NAME = "shared-memory";
const SKILL_URI = `skill://${SKILL_NAME}/SKILL.md`;

function defaultSkillsRoot(): string {
  const fromEnv = process.env["SKILLS_DIR"];
  if (fromEnv) return resolve(fromEnv);

  // Prefer the copy bundled beside this package (apps/mcp/skills) so Vercel
  // Node File Tracing and Docker both resolve SKILL.md without the monorepo root.
  const here = dirname(fileURLToPath(import.meta.url));
  const candidates = [
    resolve(here, "../skills"), // apps/mcp/skills (from src/ or dist/)
    resolve(here, "../../skills"), // when running from dist/ nested deeper
    resolve(process.cwd(), "skills"), // Root Directory = apps/mcp
    resolve(process.cwd(), "apps/mcp/skills"), // monorepo root cwd
    resolve(here, "../../../skills"), // repo-root skills/ during local monorepo dev
    "/app/skills",
  ];
  for (const c of candidates) {
    if (existsSync(join(c, SKILL_NAME, "SKILL.md"))) return c;
  }
  return candidates[0]!;
}

export function skillMdPath(skillsRoot = defaultSkillsRoot()): string {
  return join(skillsRoot, SKILL_NAME, "SKILL.md");
}

export function readSkillMarkdown(skillsRoot = defaultSkillsRoot()): string {
  const path = skillMdPath(skillsRoot);
  // Static-ish relative read so NFT can see the apps/mcp/skills copy.
  if (!existsSync(path)) {
    const bundled = join(
      dirname(fileURLToPath(import.meta.url)),
      "../skills",
      SKILL_NAME,
      "SKILL.md",
    );
    return readFileSync(bundled, "utf8");
  }
  return readFileSync(path, "utf8");
}

function parseFrontmatter(md: string): {
  name: string;
  description: string;
  [key: string]: unknown;
} {
  const match = /^---\r?\n([\s\S]*?)\r?\n---/.exec(md);
  if (!match?.[1]) {
    return {
      name: SKILL_NAME,
      description: "Engram shared memory skill",
    };
  }
  const frontmatter: Record<string, unknown> = {};
  for (const line of match[1].split(/\r?\n/)) {
    const idx = line.indexOf(":");
    if (idx === -1) continue;
    const key = line.slice(0, idx).trim();
    let value: unknown = line.slice(idx + 1).trim();
    if (
      typeof value === "string" &&
      ((value.startsWith('"') && value.endsWith('"')) ||
        (value.startsWith("'") && value.endsWith("'")))
    ) {
      value = value.slice(1, -1);
    }
    frontmatter[key] = value;
  }
  return {
    name: String(frontmatter["name"] ?? SKILL_NAME),
    description: String(
      frontmatter["description"] ?? "Engram shared memory skill",
    ),
    ...frontmatter,
  };
}

export function buildSkillEntry(skillsRoot = defaultSkillsRoot()) {
  const md = readSkillMarkdown(skillsRoot);
  const bytes = Buffer.from(md, "utf8");
  const digest = `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
  const frontmatter = parseFrontmatter(md);
  return {
    uri: SKILL_URI,
    frontmatter,
    resources: [
      {
        uri: SKILL_URI,
        digest,
        size: bytes.byteLength,
      },
    ],
  };
}

export function listSkills(skillsRoot = defaultSkillsRoot()) {
  return {
    skills: [buildSkillEntry(skillsRoot)],
  };
}

export function getSkill(uri: string, skillsRoot = defaultSkillsRoot()) {
  if (uri !== SKILL_URI && uri !== `skill://${SKILL_NAME}`) {
    return null;
  }
  return buildSkillEntry(skillsRoot);
}

export function readSkillResource(
  uri: string,
  skillsRoot = defaultSkillsRoot(),
): { uri: string; mimeType: string; text: string } | null {
  if (uri !== SKILL_URI) return null;
  const text = readSkillMarkdown(skillsRoot);
  return {
    uri: SKILL_URI,
    mimeType: "text/markdown",
    text,
  };
}

export { SKILL_URI, SKILL_NAME, defaultSkillsRoot };
