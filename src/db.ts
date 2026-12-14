import { readFileSync } from "node:fs";
import { AsyncLocalStorage } from "node:async_hooks";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { hashPassword, randomToken, sha256 } from "./crypto.js";
import { DISK_BYTES_DEFAULT, type Config } from "./config.js";

const schemaPath = resolve(dirname(fileURLToPath(import.meta.url)), "schema.sql");

type DbScope = { system?: boolean; admin?: string; mailbox?: string; key?: string; login?: string };
const dbScope = new AsyncLocalStorage<DbScope>();

export function scoped<T>(scope: DbScope, run: () => T): T {
  return dbScope.run(scope, run);
}

export function asSystem<T>(run: () => T): T {
  return scoped({ system: true }, run);
}

export function setCustomerScope(scope: { admin: string } | { mailbox: string }): void {
  const context = dbScope.getStore();
  if (context && !context.system) Object.assign(context, scope);
}

export function createPool(databaseUrl: string, systemByDefault = false): pg.Pool {
  const pool = new pg.Pool({ connectionString: databaseUrl, max: 10 });
  const connect = async () => {
    const scope = dbScope.getStore() ?? { system: systemByDefault };
    const client = await pool.connect();
    try {
      await client.query(`SELECT set_config('mtnmail.system', $1, false), set_config('mtnmail.admin_id', $2, false),
        set_config('mtnmail.mailbox_id', $3, false), set_config('mtnmail.key_hash', $4, false),
        set_config('mtnmail.login_address', $5, false)`,
        [scope.system ? "1" : "", scope.admin ?? "", scope.mailbox ?? "", scope.key ?? "", scope.login ?? ""]);
      return client;
    } catch (error) {
      client.release(true);
      throw error;
    }
  };
  // The application uses the promise-based pg API. Every checkout resets its security context.
  return new Proxy(pool, {
    get(target, key) {
      if (key === "connect") return connect;
      if (key === "query") return async (query: string | pg.QueryConfig, values?: unknown[]) => {
        const client = await connect();
        try { return typeof query === "string" ? await client.query(query, values) : await client.query(query); }
        finally { client.release(); }
      };
      const value = Reflect.get(target, key, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

export async function migrate(pool: pg.Pool, config: Pick<Config, "platformDomain" | "superadminPassword">): Promise<void> {
  await asSystem(async () => {
    const schema = readFileSync(schemaPath, "utf8");
    const revision = sha256(schema);
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("SELECT pg_advisory_xact_lock(hashtext('mtnmail-schema'))");
      await client.query("CREATE TABLE IF NOT EXISTS schema_revisions (revision text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())");
      const applied = await client.query("SELECT 1 FROM schema_revisions WHERE revision = $1", [revision]);
      if (!applied.rowCount) {
        await client.query(schema);
        await client.query("INSERT INTO schema_revisions (revision) VALUES ($1)", [revision]);
      }
      await client.query(
        `INSERT INTO platform_settings (id, platform_domain, disk_bytes, webhook_secret)
         VALUES (1, $1, $2, $3) ON CONFLICT (id) DO NOTHING`,
        [config.platformDomain, DISK_BYTES_DEFAULT, randomToken(24)],
      );
      if (!(await client.query("SELECT 1 FROM superadmins WHERE id = 1")).rowCount) {
        await client.query("INSERT INTO superadmins (id, password_hash) VALUES (1, $1)", [await hashPassword(config.superadminPassword)]);
      }
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  });
}

export async function resetDatabase(pool: pg.Pool, config: Pick<Config, "platformDomain" | "superadminPassword">): Promise<void> {
  await pool.query("DROP SCHEMA IF EXISTS public CASCADE");
  await pool.query("CREATE SCHEMA public");
  await pool.query("GRANT ALL ON SCHEMA public TO CURRENT_USER");
  await pool.query("GRANT ALL ON SCHEMA public TO public");
  await migrate(pool, config);
}

export type Db = pg.Pool | pg.PoolClient;
