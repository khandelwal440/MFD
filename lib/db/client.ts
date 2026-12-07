import { randomUUID } from "node:crypto";
import { MIGRATIONS } from "./migrations";
import { seedDemoData } from "./seed";

// One small query interface over two drivers:
//  - DATABASE_URL set   -> node-postgres against a real PostgreSQL server
//  - DATABASE_URL unset -> PGlite, an embedded PostgreSQL stored in PGLITE_DIR
//    (default .data/pglite), so local development needs no server.
// Both speak the same SQL, so queries and migrations are shared.

export interface Queryable {
  query<T = Record<string, unknown>>(text: string, params?: unknown[]): Promise<T[]>;
}

export interface Db extends Queryable {
  tx<T>(fn: (q: Queryable) => Promise<T>): Promise<T>;
  close(): Promise<void>;
  driver: "postgres" | "pglite";
}

// Return DATE as 'YYYY-MM-DD' (no timezone shifts), NUMERIC/BIGINT as numbers.
const OID = { int8: 20, date: 1082, numeric: 1700 };

async function connectPostgres(url: string): Promise<Db> {
  const pg = await import("pg");
  const { Pool, types } = pg.default ?? pg;
  types.setTypeParser(OID.date, (v: string) => v);
  types.setTypeParser(OID.numeric, (v: string) => Number(v));
  types.setTypeParser(OID.int8, (v: string) => Number(v));
  const pool = new Pool({
    connectionString: url,
    max: Number(process.env.DATABASE_POOL_MAX || 10),
    ssl: process.env.DATABASE_SSL === "true" ? { rejectUnauthorized: process.env.DATABASE_SSL_REJECT_UNAUTHORIZED !== "false" } : undefined,
  });
  pool.on("error", (e) => console.error("[db] idle client error:", e.message));
  return {
    driver: "postgres",
    async query(text, params) {
      return (await pool.query(text, params as unknown[])).rows;
    },
    async tx(fn) {
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        const result = await fn({ query: async (t, p) => (await client.query(t, p as unknown[])).rows });
        await client.query("COMMIT");
        return result;
      } catch (e) {
        await client.query("ROLLBACK").catch(() => {});
        throw e;
      } finally {
        client.release();
      }
    },
    close: () => pool.end(),
  };
}

async function connectPglite(dir: string): Promise<Db> {
  const { PGlite } = await import("@electric-sql/pglite");
  if (dir !== "memory://") {
    const fs = await import("node:fs");
    fs.mkdirSync(dir, { recursive: true });
  }
  const parsers = {
    [OID.date]: (v: string) => v,
    [OID.numeric]: (v: string) => Number(v),
    [OID.int8]: (v: string) => Number(v),
  };
  const db = new PGlite(dir, { parsers });
  await db.waitReady;
  return {
    driver: "pglite",
    async query(text, params) {
      return (await db.query(text, params as unknown[])).rows as never;
    },
    tx(fn) {
      return db.transaction((t) => fn({ query: async (q, p) => (await t.query(q, p as unknown[])).rows as never }));
    },
    close: () => db.close(),
  };
}

async function migrate(db: Db) {
  await db.query(`CREATE TABLE IF NOT EXISTS schema_migrations (id text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())`);
  const done = new Set((await db.query<{ id: string }>(`SELECT id FROM schema_migrations`)).map((r) => r.id));
  for (const m of MIGRATIONS) {
    if (done.has(m.id)) continue;
    await db.tx(async (q) => {
      // Statements run one at a time so the same code works on both drivers.
      for (const stmt of splitSql(m.sql)) await q.query(stmt);
      await q.query(`INSERT INTO schema_migrations (id) VALUES ($1)`, [m.id]);
    });
    console.log(`[db] applied migration ${m.id}`);
  }
}

function splitSql(sql: string): string[] {
  return sql
    .replace(/--.*$/gm, "")
    .split(";")
    .map((s) => s.trim())
    .filter(Boolean);
}

function shouldSeed() {
  if (process.env.SEED_DEMO_DATA === "false") return false;
  return process.env.NODE_ENV !== "production" || process.env.SEED_DEMO_DATA === "true";
}

async function open(): Promise<Db> {
  const url = process.env.DATABASE_URL;
  const db = url ? await connectPostgres(url) : await connectPglite(process.env.PGLITE_DIR || ".data/pglite");
  await migrate(db);
  if (shouldSeed()) await seedDemoData(db);
  return db;
}

const g = globalThis as unknown as { __mfpDb?: Promise<Db> };

// Lazily connects, migrates and (in development) seeds, once per process.
export function getDb(): Promise<Db> {
  if (!g.__mfpDb) {
    g.__mfpDb = open().catch((e) => {
      g.__mfpDb = undefined; // allow a retry on the next request
      throw e;
    });
  }
  return g.__mfpDb;
}

export async function resetDbForTests(): Promise<Db> {
  if (g.__mfpDb) await (await g.__mfpDb).close().catch(() => {});
  g.__mfpDb = undefined;
  return getDb();
}

export const newId = () => randomUUID();
