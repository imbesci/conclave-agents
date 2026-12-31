import type { ConclaveModels } from "../src/index.ts";
import { type Case, CASES } from "./cases.ts";
import { evaluateCase, type Result } from "./run-case.ts";
import { startStandInServers } from "./stand-in-servers.ts";

export const kindOf = (c: Case) =>
  c.bySubagent
    ? "subagents"
    : !c.want.length
      ? "no tool for it"
      : c.want.some((w) => w.startsWith("netsuite."))
        ? "connectors"
        : "built in";

export function passes(results: readonly Pick<Result, "id" | "ok">[]): boolean {
  const share = (rs: readonly { ok: boolean }[]) => rs.filter((r) => r.ok).length / rs.length;
  const kindOfResult = (r: { id: string }) => kindOf(CASES.find((c) => c.id === r.id)!);
  const kinds = [...new Set(results.map(kindOfResult))].map((kind) =>
    results.filter((r) => kindOfResult(r) === kind),
  );
  return results.length > 0 && share(results) >= 0.85 && kinds.every((rs) => share(rs) >= 2 / 3);
}

export async function evaluate(
  models: () => ConclaveModels,
  cases: readonly Case[] = CASES,
  opts: { parallel?: number; budgetMs?: number; onResult?: (r: Result) => void } = {},
): Promise<Result[]> {
  const up = await startStandInServers();

  const results: Result[] = [];
  const queue = [...cases];
  try {
    await Promise.all(
      Array.from({ length: Math.max(1, opts.parallel ?? 4) }, async () => {
        for (let c = queue.shift(); c; c = queue.shift()) {
          const r = await evaluateCase(c, { up, models, budgetMs: opts.budgetMs });
          results.push(r);
          opts.onResult?.(r);
        }
      }),
    );
  } finally {
    for (const { server } of up.values()) server.close();
  }
  return results;
}
