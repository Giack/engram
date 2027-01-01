import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

export const SKILL_NAME = "shared-memory";
export const SKILL_URI = `skill://${SKILL_NAME}/SKILL.md`;

export type SkillMarkdownReader = (skillsRoot?: string) => string;

export function skillMdPath(skillsRoot: string): string {
  return join(skillsRoot, SKILL_NAME, "SKILL.md");
}

export function defaultReadSkillMarkdown(skillsRoot: string): string {
  return readFileSync(skillMdPath(skillsRoot), "utf8");
}

export function parseSkillFrontmatter(md: string): {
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

export function buildSkillEntryFromMarkdown(md: string) {
  const bytes = Buffer.from(md, "utf8");
  const digest = `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
  const frontmatter = parseSkillFrontmatter(md);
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

export function resolveSkillMarkdownFromRoot(
  skillsRoot: string,
  reader?: SkillMarkdownReader,
): string {
  if (reader) return reader(skillsRoot);
  if (!existsSync(skillMdPath(skillsRoot))) {
    throw new Error(`Skill file not found: ${skillMdPath(skillsRoot)}`);
  }
  return defaultReadSkillMarkdown(skillsRoot);
}

export function listSkillsFromRoot(
  skillsRoot: string,
  reader?: SkillMarkdownReader,
) {
  const md = resolveSkillMarkdownFromRoot(skillsRoot, reader);
  return {
    skills: [buildSkillEntryFromMarkdown(md)],
  };
}

export function getSkillFromRoot(
  uri: string,
  skillsRoot: string,
  reader?: SkillMarkdownReader,
) {
  if (uri !== SKILL_URI && uri !== `skill://${SKILL_NAME}`) {
    return null;
  }
  const md = resolveSkillMarkdownFromRoot(skillsRoot, reader);
  return buildSkillEntryFromMarkdown(md);
}

export function readSkillResourceFromRoot(
  uri: string,
  skillsRoot: string,
  reader?: SkillMarkdownReader,
): { uri: string; mimeType: string; text: string } | null {
  if (uri !== SKILL_URI) return null;
  const text = resolveSkillMarkdownFromRoot(skillsRoot, reader);
  return {
    uri: SKILL_URI,
    mimeType: "text/markdown",
    text,
  };
}
