import { Signer } from "@aws-sdk/rds-signer";
import pg from "pg";
import { createLogger } from "../../observability/logging.ts";
import { CONCURRENT_INDEXES, SCHEMA } from "../schema.ts";

export const stateLog = createLogger("conclave.agents.state");
export function resolveDbPoolMax(): number {
  const raw = Number(process.env.CONCLAVE_AGENTS_DB_POOL_MAX ?? 20);
  return Number.isFinite(raw) && raw >= 1 ? Math.floor(raw) : 20;
}
export class PgConnection {
  readonly pool: pg.Pool;

  constructor(
    url = process.env.CONCLAVE_AGENTS_DB_URL ?? "postgresql://postgres@localhost:5432/conclave_agents",
  ) {
    const max = resolveDbPoolMax();
    if (process.env.CONCLAVE_AGENTS_DB_IAM === "1") {
      const u = new URL(url);
      const signer = new Signer({
        hostname: u.hostname,
        port: Number(u.port || 5432),
        username: decodeURIComponent(u.username),
        region: process.env.AWS_REGION,
      });
      this.pool = new pg.Pool({
        connectionString: url,
        max,
        password: () => signer.getAuthToken(),
        ssl: { rejectUnauthorized: true },
      });
    } else {
      this.pool = new pg.Pool({ connectionString: url, max });
    }
    this.pool.on("error", (err) => {
      stateLog.warn("conclave-agents pg pool idle client error", {
        event: "state.pg_pool_error",
        error: err,
      });
    });
  }

  async migrate(): Promise<void> {
    const client = await this.pool.connect();
    let destroyClient = false;
    try {
      let locked = false;
      while (!locked) {
        const res = await client.query<{ locked: boolean }>(
          "select pg_try_advisory_lock(hashtext('conclave_agents_schema_migrate')) as locked",
        );
        locked = Boolean(res.rows[0]?.locked);
        if (locked) break;
        await new Promise((r) => setTimeout(r, 50));
      }
      try {
        await client.query("begin");
        try {
          await client.query(SCHEMA);
          await client.query("commit");
        } catch (err) {
          await client.query("rollback").catch(() => {
            destroyClient = true;
          });
          throw err;
        }
        for (const idx of CONCURRENT_INDEXES) {
          const invalid = await client.query<{ invalid: boolean }>(
            `select not i.indisvalid as invalid
               from pg_index i
               join pg_class c on c.oid = i.indexrelid
               join pg_namespace n on n.oid = c.relnamespace
              where c.relname = $1 and n.nspname = current_schema()`,
            [idx.name],
          );
          if (invalid.rows[0]?.invalid) {
            await client.query(`drop index concurrently if exists ${idx.name}`);
          }
          await client.query(idx.ddl);
        }
      } finally {
        await client
          .query("select pg_advisory_unlock(hashtext('conclave_agents_schema_migrate'))")
          .catch(() => {
            destroyClient = true;
          });
      }
    } finally {
      client.release(destroyClient);
    }
  }

  async withAdvisoryLock<T>(lockName: string, fn: () => Promise<T>): Promise<T> {
    const client = await this.pool.connect();
    let destroyClient = false;
    try {
      await client.query("select pg_advisory_lock(hashtext($1))", [lockName]);
      try {
        return await fn();
      } finally {
        await client.query("select pg_advisory_unlock(hashtext($1))", [lockName]).catch(() => {
          destroyClient = true;
        });
      }
    } finally {
      client.release(destroyClient);
    }
  }

  async close(): Promise<void> {
    await this.pool.end();
  }
}
