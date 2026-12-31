import { type Lease, LeaseLost, LeaseHeld } from "../types.ts";
import { PgConnection } from "./connection.ts";

export const TTL_MS = Number(process.env.CONCLAVE_LEASE_TTL_MS ?? 45000);
const MARGIN_MS = 5000;
export class TimedLease implements Lease {
  readonly token: number;
  private validUntil: number;
  private readonly doRenew: () => Promise<boolean>;
  private readonly doRelease: () => Promise<void>;

  constructor(
    token: number,
    doRenew: () => Promise<boolean>,
    doRelease: () => Promise<void>,
    startedAt: number,
  ) {
    this.token = token;
    this.doRenew = doRenew;
    this.doRelease = doRelease;
    this.validUntil = startedAt + TTL_MS - MARGIN_MS;
  }

  assertValid(): void {
    if (Date.now() > this.validUntil)
      throw new LeaseLost("harness lease expired; another worker may own this task now");
  }

  async renew(): Promise<void> {
    const startedAt = Date.now();
    this.validUntil = (await this.doRenew()) ? startedAt + TTL_MS - MARGIN_MS : 0;
  }

  async release(): Promise<void> {
    this.validUntil = 0;
    await this.doRelease();
  }
}

export class PgLeases extends PgConnection {
  async acquire(rootTaskId: string, holder: string): Promise<Lease> {
    const startedAt = Date.now();
    const { rows } = await this.pool.query(
      `insert into harness_lease (root_task_id, holder, token, expires_at)
       values ($1, $2, 1, now() + make_interval(secs => $3))
       on conflict (root_task_id) do update
         set holder = excluded.holder, token = harness_lease.token + 1, expires_at = excluded.expires_at
         where harness_lease.expires_at < now() or harness_lease.holder = excluded.holder
       returning token`,
      [rootTaskId, holder, TTL_MS / 1000],
    );
    if (rows.length === 0) throw new LeaseHeld(`task ${rootTaskId} is running on another worker`);
    const token = Number(rows[0].token);
    return new TimedLease(
      token,
      async () =>
        (
          await this.pool.query(
            "update harness_lease set expires_at = now() + make_interval(secs => $3) where root_task_id = $1 and token = $2",
            [rootTaskId, token, TTL_MS / 1000],
          )
        ).rowCount === 1,
      async () => {
        await this.pool.query(
          "update harness_lease set expires_at = now() where root_task_id = $1 and token = $2",
          [rootTaskId, token],
        );
      },
      startedAt,
    );
  }
}
