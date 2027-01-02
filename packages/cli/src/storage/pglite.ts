import { PGlite, type PGliteOptions } from "@electric-sql/pglite";
import type { DbClient, DbPool, DbQueryResult } from "@engram/core";
import type { QueryResultRow } from "pg";
import { loadSeaPgliteAssets } from "./sea.js";

/**
 * Simple FIFO async mutex so single-connection PGLite never interleaves
 * concurrent `withTenantTx` transactions (`BEGIN` / `set_config` / `COMMIT`).
 */
class AsyncMutex {
  private chain: Promise<void> = Promise.resolve();

  acquire(): Promise<() => void> {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const prev = this.chain;
    this.chain = prev.then(() => gate);
    return prev.then(() => {
      let released = false;
      return () => {
        if (released) return;
        released = true;
        release();
      };
    });
  }
}

export interface PgliteDbPoolOptions {
  /** Filesystem directory for persistent DB, or `"memory://"` for ephemeral tests. */
  dataDir?: string;
}

/**
 * Driver-agnostic `DbPool` adapter backed by embedded `@electric-sql/pglite`.
 *
 * Keeps the exact same PostgreSQL SQL, `tsvector` FTS, migrations, and
 * `withTenantTx` contract as production `pg.Pool` so local mode can seamlessly
 * upgrade to Postgres Team / Cloud without a second SQL dialect.
 */
export class PgliteDbPool implements DbPool {
  private readonly db: PGlite;
  private readonly mutex = new AsyncMutex();
  private closed = false;

  constructor(opts: PgliteDbPoolOptions = {}) {
    const dir = opts.dataDir;
    const seaAssets = loadSeaPgliteAssets();
    const pgliteOpts: PGliteOptions | undefined = seaAssets
      ? {
          pgliteWasmModule: seaAssets.pgliteWasmModule,
          initdbWasmModule: seaAssets.initdbWasmModule,
          fsBundle: seaAssets.fsBundle,
        }
      : undefined;

    if (dir && dir !== "memory://") {
      this.db = pgliteOpts ? new PGlite(dir, pgliteOpts) : new PGlite(dir);
    } else {
      this.db = pgliteOpts ? new PGlite(pgliteOpts) : new PGlite();
    }
  }

  private async runQuery<R extends QueryResultRow = QueryResultRow>(
    text: string,
    values?: unknown[],
  ): Promise<DbQueryResult<R>> {
    await this.db.waitReady;
    const res = await this.db.query<R>(text, values);
    const rowCount =
      typeof res.affectedRows === "number" ? res.affectedRows : res.rows.length;
    return {
      rows: res.rows,
      rowCount,
    };
  }

  private async runExec(sql: string): Promise<void> {
    await this.db.waitReady;
    await this.db.exec(sql);
  }

  private assertOpen(): void {
    if (this.closed) {
      throw new Error("PgliteDbPool is closed");
    }
  }

  async query<R extends QueryResultRow = QueryResultRow>(
    text: string,
    values?: unknown[],
  ): Promise<DbQueryResult<R>> {
    this.assertOpen();
    const release = await this.mutex.acquire();
    try {
      this.assertOpen();
      return await this.runQuery<R>(text, values);
    } finally {
      release();
    }
  }

  async exec(sql: string): Promise<void> {
    this.assertOpen();
    const release = await this.mutex.acquire();
    try {
      this.assertOpen();
      await this.runExec(sql);
    } finally {
      release();
    }
  }

  async connect(): Promise<DbClient> {
    this.assertOpen();
    const unlock = await this.mutex.acquire();
    if (this.closed) {
      unlock();
      throw new Error("PgliteDbPool is closed");
    }

    let released = false;
    const assertClientActive = () => {
      if (released) {
        throw new Error("PgliteDbPool client already released");
      }
    };

    const client: DbClient = {
      query: async <R extends QueryResultRow = QueryResultRow>(
        text: string,
        values?: unknown[],
      ): Promise<DbQueryResult<R>> => {
        assertClientActive();
        return this.runQuery<R>(text, values);
      },
      exec: async (sql: string): Promise<void> => {
        assertClientActive();
        await this.runExec(sql);
      },
      release: () => {
        if (released) return;
        released = true;
        unlock();
      },
    };

    return client;
  }

  async end(): Promise<void> {
    if (this.closed) return;
    const unlock = await this.mutex.acquire();
    try {
      if (this.closed) return;
      this.closed = true;
      await this.db.waitReady;
      await this.db.close();
    } finally {
      unlock();
    }
  }
}
