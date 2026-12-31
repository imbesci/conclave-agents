import type { AddressInfo } from "node:net";

import { expect, it } from "vitest";

import { type CoreClient } from "../../../packages/harness/src/core/client/client.ts";
import { BrokerUnavailable, CoreHttpError, MintDenied } from "../../../packages/harness/src/core/errors.ts";
import { type WidgetReadResult } from "../../../packages/harness/src/core/records/widgets.ts";
import { createApi } from "../src/http/server.ts";
import { refreshWidgets } from "../src/routes/widgets.ts";

const meta = {
  label_ids: [7],
  server: "store1",
  epoch: 1,
  task_id: "t1",
  artifact_ids: [],
  status: "ok" as const,
  approval_id: null,
};

function world(
  keys: string[],
  answer: (key: string) => { text: string; isError?: boolean } | Error,
  mint?: () => Error,
) {
  const seen = { minted: [] as string[], handedIn: [] as WidgetReadResult[], atOnce: 0, most: 0 };
  const core = {
    beginWidgetReads: async () => ({
      task_id: keys.length ? "t1" : null,
      reads: keys.map((key) => ({ key, server: "store1", tool: "query", args: { kind: key } })),
    }),
    endWidgetReads: async (_task: string, results: WidgetReadResult[]) => {
      seen.handedIn = results;
      return { ok: true };
    },
    mint: async (_task: string, tool: string) => {
      if (mint) throw mint();
      seen.minted.push(tool);
      return "tok";
    },
  };
  const bridge = {
    call: async (_server: string, _tool: string, args: Record<string, unknown>) => {
      seen.most = Math.max(seen.most, ++seen.atOnce);
      await new Promise((r) => setTimeout(r, 5));
      seen.atOnce--;
      const a = answer(String(args.kind));
      if (a instanceof Error) throw a;
      return { text: a.text, isError: a.isError ?? false, conclave: meta };
    },
  };
  return { core, bridge, seen };
}

it("reads every due widget with a token of its own, a few at a time, and hands the answers in", async () => {
  const keys = Array.from({ length: 9 }, (_, i) => `w${i}`);
  const w = world(keys, (key) => ({ text: JSON.stringify({ items: [{ key }], summary: "Ref" }) }));
  expect(await refreshWidgets(w, { viewer: "ana" })).toEqual({ read: 9 });
  expect(w.seen.minted).toEqual(keys.map(() => "store1.query"));
  expect(w.seen.most).toBeLessThanOrEqual(4);
  expect(w.seen.handedIn.map((r) => r.key).sort()).toEqual(keys);
  expect(w.seen.handedIn.find((r) => r.key === "w3")).toEqual({
    key: "w3",
    rows: [{ key: "w3" }],
    label_ids: [7],
  });
});

it("reads nothing when nothing is due", async () => {
  const w = world([], () => new Error("not called"));
  expect(await refreshWidgets(w, { viewer: "ana" })).toEqual({ read: 0 });
  expect(w.seen.handedIn).toEqual([]);
});

it("hands a preview back", async () => {
  const w = world(["preview"], () => ({ text: '{"items":[{"total":1}]}' }));
  expect((await refreshWidgets(w, { viewer: "ana", preview: {} })).preview).toMatchObject({
    rows: [{ total: 1 }],
  });
});

it("says in plain words what went wrong, and lets one failure leave the others alone", async () => {
  const w = world(["good", "invalid", "refused", "slow", "down", "odd"], (key) =>
    key === "good"
      ? { text: '{"items":[]}' }
      : key === "invalid"
        ? { text: "invalid query: unknown field 'x'", isError: true }
        : key === "refused"
          ? { text: "refused: epoch revoked at 10.0.0.4", isError: true }
          : key === "slow"
            ? { text: "query timed out; narrow filters", isError: true }
            : key === "odd"
              ? { text: "not json" }
              : new Error("connect ECONNREFUSED 10.0.0.4:8201"),
  );
  await refreshWidgets(w, { viewer: "ana" });
  const by = Object.fromEntries(w.seen.handedIn.map((r) => [r.key, r]));
  expect(by.good!.rows).toEqual([]);
  expect(by.invalid!.error).toBe("The source can't answer this: unknown field 'x'");
  expect(by.refused).toMatchObject({ denied: true, error: "You don't have access to this source." });
  expect(by.slow!.error).toMatch(/too long/);
  expect(by.down!.error).toBe("The source didn't answer in time.");
  expect(by.odd!.error).toBe("The source couldn't answer.");
});

it("tells a refusal by the broker from a broker that is away", async () => {
  const denied = world(
    ["a"],
    () => new Error("x"),
    () => new MintDenied("ana may not use store1.query", false),
  );
  await refreshWidgets(denied, { viewer: "ana" });
  expect(denied.seen.handedIn[0]).toMatchObject({ denied: true });
  const gated = world(
    ["a"],
    () => new Error("x"),
    () => new MintDenied("store1.query requires approval before running", false),
  );
  await refreshWidgets(gated, { viewer: "ana" });
  expect(gated.seen.handedIn[0]!.error).toMatch(/asks for an approval/);
  const away = world(
    ["a"],
    () => new Error("x"),
    () => new BrokerUnavailable("503"),
  );
  await refreshWidgets(away, { viewer: "ana" });
  expect(away.seen.handedIn[0]).toEqual({ key: "a", error: "The source didn't answer in time." });
});

it("answers over HTTP, and passes core's refusal on", async () => {
  const w = world(["a"], () => ({ text: '{"items":[]}' }));
  let refuse = false;
  const begin = w.core.beginWidgetReads;
  w.core.beginWidgetReads = async () => {
    if (refuse) throw new CoreHttpError(429, "try again in a minute");
    return begin();
  };
  const api = createApi({
    core: w.core as unknown as CoreClient,
    temporal: {} as never,
    parks: {} as never,
    bridge: w.bridge,
    checkCaller: async (h) => h === "Bearer ok",
  });
  await new Promise<void>((r) => api.listen(0, "127.0.0.1", r));
  const post = async (body: object, token = "ok") => {
    const url = `http://127.0.0.1:${(api.address() as AddressInfo).port}/v1/widgets/refresh`;
    const r = await fetch(url, {
      method: "POST",
      headers: { authorization: `Bearer ${token}` },
      body: JSON.stringify(body),
    });
    return { status: r.status, data: await r.json() };
  };
  try {
    expect(await post({ viewer: "ana" })).toEqual({ status: 200, data: { read: 1 } });
    expect((await post({})).status).toBe(400);
    expect((await post({ viewer: "ana" }, "no")).status).toBe(401);
    refuse = true;
    expect(await post({ viewer: "ana" })).toEqual({ status: 429, data: { detail: "try again in a minute" } });
  } finally {
    api.close();
  }
});
