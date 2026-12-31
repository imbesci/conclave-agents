import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync } from "node:fs";
import { createServer as createHttpServer, type Server } from "node:http";
import { type AddressInfo, createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Connection } from "@temporalio/client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { PgState } from "@conclave/harness";

const REPO = resolve(import.meta.dirname, "../../..");
const POSTGRES = process.env.CONCLAVE_TEST_PG ?? "postgresql://postgres@localhost:5432";
const EXIT_WAIT_MS = 15_000;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function freePort(): Promise<number> {
  const server = createServer().listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address() as AddressInfo;
  server.close();
  await once(server, "close");
  return port;
}

async function eventually(check: () => Promise<boolean>): Promise<void> {
  for (let i = 0; i < 120; i++) {
    if (await check().catch(() => false)) return;
    await sleep(500);
  }
  throw new Error("it never became ready");
}

const hasTemporal = (() => {
  try {
    execFileSync("temporal", ["--version"]);
    return true;
  } catch {
    return false;
  }
})();

const hasPostgres = await (async () => {
  const server = new PgState(`${POSTGRES}/postgres`);
  try {
    await server.pool.query("select 1");
    return true;
  } catch {
    return false;
  } finally {
    await server.close();
  }
})();

describe.skipIf(!hasTemporal || !hasPostgres)("a worker told to stop", () => {
  const database = `conclave_agents_test_${randomUUID().slice(0, 8)}`;
  let admin: PgState;
  let core: Server;
  let temporal: ChildProcess;
  let temporalAddress: string;
  let worker: ChildProcess | undefined;

  beforeAll(async () => {
    admin = new PgState(`${POSTGRES}/postgres`);
    await admin.pool.query(`create database ${database}`);

    core = createHttpServer((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end("[]");
    }).listen(0, "127.0.0.1");
    await once(core, "listening");

    const port = await freePort();
    temporalAddress = `127.0.0.1:${port}`;
    temporal = spawn(
      "temporal",
      ["server", "start-dev", "--headless", "--ip", "127.0.0.1", "--port", `${port}`, "--log-level", "error"],
      { stdio: "ignore" },
    );
    await eventually(async () => {
      const connection = await Connection.connect({ address: temporalAddress });
      await connection.close();
      return true;
    });
  }, 90_000);

  afterAll(async () => {
    worker?.kill("SIGKILL");
    temporal?.kill("SIGKILL");
    core?.close();
    await admin?.pool.query(`drop database if exists ${database} with (force)`);
    await admin?.close();
  });

  it("exits, instead of staying behind as an idle process", async () => {
    const coreUrl = `http://127.0.0.1:${(core.address() as AddressInfo).port}`;
    const healthPort = await freePort();
    worker = spawn(process.execPath, ["services/worker/src/main.ts"], {
      cwd: REPO,
      stdio: "ignore",
      env: {
        ...process.env,
        TEMPORAL_ADDRESS: temporalAddress,
        CONCLAVE_TASK_QUEUE: database,
        CONCLAVE_AGENTS_DB_URL: `${POSTGRES}/${database}`,
        CONCLAVE_SESSION_URL: coreUrl,
        CONCLAVE_BROKER_URL: coreUrl,
        CONCLAVE_WORKER_HEALTH_PORT: `${healthPort}`,
        CONCLAVE_HARNESS_DIR: mkdtempSync(join(tmpdir(), "conclave-worker-exit-")),
      },
    });
    const exited = once(worker, "exit");
    await eventually(async () => (await fetch(`http://127.0.0.1:${healthPort}/readyz`)).ok);

    worker.kill("SIGTERM");
    const outcome = await Promise.race([exited, sleep(EXIT_WAIT_MS).then(() => "still running")]);
    expect(outcome).toEqual([0, null]);
  }, 90_000);
});
