import type { QueryResultRow } from "pg";

export interface DbQueryResult<R extends QueryResultRow = QueryResultRow> {
  rows: R[];
  rowCount: number | null;
}

export interface DbClient {
  query<R extends QueryResultRow = QueryResultRow>(
    text: string,
    values?: unknown[],
  ): Promise<DbQueryResult<R>>;
  release(err?: Error | boolean): void;
  /** Optional multi-statement SQL execution (used by embedded PGLite for migrations). */
  exec?(sql: string): Promise<void>;
}

export interface DbPool {
  query<R extends QueryResultRow = QueryResultRow>(
    text: string,
    values?: unknown[],
  ): Promise<DbQueryResult<R>>;
  connect(): Promise<DbClient>;
  end(): Promise<void>;
  /** Optional multi-statement SQL execution (used by embedded PGLite for migrations). */
  exec?(sql: string): Promise<void>;
}

export type DbQueryable = Pick<DbClient, "query" | "exec">;
