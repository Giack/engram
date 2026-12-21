/**
 * Catches Better Auth schema drift before deploy: every table/column from
 * getAuthTables(auth.options) must appear in db/migrations/*.sql.
 */
import { readFileSync, readdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { beforeAll, describe, expect, it } from "vitest";
import { getAuthTables } from "better-auth/db";

const HERE = dirname(fileURLToPath(import.meta.url));
const MIGRATIONS_DIR = resolve(HERE, "../../../../db/migrations");

type SqlColumn = { name: string; sqlType: string };

/** Parse CREATE TABLE / ALTER TABLE ADD COLUMN from Engram SQL migrations. */
function parseMigrationSchema(sqlFiles: string[]): Map<string, Map<string, SqlColumn>> {
  const tables = new Map<string, Map<string, SqlColumn>>();

  const ensureTable = (table: string) => {
    let cols = tables.get(table);
    if (!cols) {
      cols = new Map();
      tables.set(table, cols);
    }
    return cols;
  };

  const addColumn = (table: string, name: string, sqlType: string) => {
    const cols = ensureTable(table);
    // First definition wins; later ADD COLUMN IF NOT EXISTS is a no-op if present.
    if (!cols.has(name)) {
      cols.set(name, { name, sqlType: normalizeSqlType(sqlType) });
    }
  };

  for (const file of sqlFiles) {
    const sql = readFileSync(join(MIGRATIONS_DIR, file), "utf8");

    // CREATE TABLE IF NOT EXISTS "name" ( ... );
    const createRe =
      /CREATE\s+TABLE\s+IF\s+NOT\s+EXISTS\s+"([^"]+)"\s*\(([\s\S]*?)\)\s*;/gi;
    for (const match of sql.matchAll(createRe)) {
      const table = match[1]!;
      const body = match[2]!;
      ensureTable(table);
      for (const line of body.split("\n")) {
        const trimmed = line.trim().replace(/,$/, "");
        if (!trimmed || trimmed.startsWith("--")) continue;
        const colMatch = trimmed.match(/^"([^"]+)"\s+([a-zA-Z0-9_]+)(?:\s|$)/);
        if (!colMatch) continue;
        addColumn(table, colMatch[1]!, colMatch[2]!);
      }
    }

    // ALTER TABLE "name" ADD COLUMN IF NOT EXISTS "col" type ...;
    const alterRe =
      /ALTER\s+TABLE\s+"([^"]+)"\s+ADD\s+COLUMN\s+IF\s+NOT\s+EXISTS\s+"([^"]+)"\s+([a-zA-Z0-9_]+)/gi;
    for (const match of sql.matchAll(alterRe)) {
      addColumn(match[1]!, match[2]!, match[3]!);
    }
  }

  return tables;
}

function normalizeSqlType(raw: string): string {
  const t = raw.toLowerCase();
  if (t === "timestamp" || t === "timestamptz") return "timestamptz";
  return t;
}

/** Map Better Auth field types to expected Postgres types in Engram migrations. */
function expectedSqlType(fieldType: string | string[]): string {
  const t = Array.isArray(fieldType) ? fieldType[0]! : fieldType;
  switch (t) {
    case "string":
      return "text";
    case "boolean":
      return "boolean";
    case "number":
      return "integer";
    case "date":
      return "timestamptz";
    case "string[]":
    case "number[]":
    case "json":
      // Better Auth postgres adapter stores arrays/json as jsonb.
      return "jsonb";
    default:
      return "text";
  }
}

describe("Better Auth migration schema sync", () => {
  let expectedTables: ReturnType<typeof getAuthTables>;
  let migrationSchema: Map<string, Map<string, SqlColumn>>;

  beforeAll(async () => {
    // auth.ts constructs a Pool; stub URL so import works without live Postgres.
    process.env["DATABASE_URL"] ??=
      "postgresql://engram_admin:engram_admin_dev@127.0.0.1:5432/engram_test";
    process.env["BETTER_AUTH_SECRET"] ??=
      "test-only-better-auth-secret-32chars!!";

    const { auth } = await import("./auth.js");
    expectedTables = getAuthTables(auth.options);

    const files = readdirSync(MIGRATIONS_DIR)
      .filter((f) => f.endsWith(".sql"))
      .sort();
    migrationSchema = parseMigrationSchema(files);
  });

  it("covers every Better Auth table and column from getAuthTables", () => {
    const missingTables: string[] = [];
    const missingColumns: string[] = [];
    const typeMismatches: string[] = [];

    for (const [key, table] of Object.entries(expectedTables)) {
      const tableName = table.modelName ?? key;
      const migrated = migrationSchema.get(tableName);
      if (!migrated) {
        missingTables.push(tableName);
        continue;
      }

      // Better Auth always uses string "id" PK even when omitted from fields.
      if (!migrated.has("id")) {
        missingColumns.push(`${tableName}.id`);
      }

      for (const [fieldKey, field] of Object.entries(table.fields)) {
        const colName = field.fieldName ?? fieldKey;
        const col = migrated.get(colName);
        if (!col) {
          missingColumns.push(`${tableName}.${colName}`);
          continue;
        }
        const want = expectedSqlType(field.type as string | string[]);
        if (col.sqlType !== want) {
          typeMismatches.push(
            `${tableName}.${colName}: migration=${col.sqlType} expected=${want}`,
          );
        }
      }
    }

    expect({
      missingTables,
      missingColumns,
      typeMismatches,
    }).toEqual({
      missingTables: [],
      missingColumns: [],
      typeMismatches: [],
    });
  });
});
