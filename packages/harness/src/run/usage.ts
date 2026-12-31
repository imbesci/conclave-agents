import type { OpenRun } from "./state.ts";
import { UsageDoc, type Conversation, type Harness, type UsageState } from "@earendil-works/pi-durable";
import type { RunOutcome, TaskUsageSummary } from "./types.ts";
import type { Context } from "@earendil-works/chord/context";
import type { Usage } from "@earendil-works/pi-ai";

export function summarizeUsage(
  usage: UsageState | undefined,
  startedAtMs: number,
  tokenBudget?: number | null,
  budgetExceeded?: boolean,
): TaskUsageSummary {
  let inputTokens = 0;
  let outputTokens = 0;
  let cacheReadTokens = 0;
  let cacheWriteTokens = 0;
  let totalTokens = 0;
  let costUsd = 0;
  const models: TaskUsageSummary["models"] = {};
  for (const [k, u] of Object.entries(usage?.models ?? {})) {
    const rec = u as {
      input?: number;
      output?: number;
      cacheRead?: number;
      cacheWrite?: number;
      totalTokens?: number;
      cost?: { total?: number };
    };
    const inp = Number(rec.input ?? 0) || 0;
    const out = Number(rec.output ?? 0) || 0;
    const cr = Number(rec.cacheRead ?? 0) || 0;
    const cw = Number(rec.cacheWrite ?? 0) || 0;
    const tot = Number(rec.totalTokens ?? inp + out + cr + cw) || 0;
    const c = Number(rec.cost?.total ?? 0) || 0;
    inputTokens += inp;
    outputTokens += out;
    cacheReadTokens += cr;
    cacheWriteTokens += cw;
    totalTokens += tot;
    costUsd += c;
    models[k] = {
      input_tokens: inp,
      output_tokens: out,
      cache_read_tokens: cr,
      cache_write_tokens: cw,
      total_tokens: tot,
      cost_usd: Number(c.toFixed(6)),
    };
  }
  return {
    input_tokens: inputTokens,
    output_tokens: outputTokens,
    cache_read_tokens: cacheReadTokens,
    cache_write_tokens: cacheWriteTokens,
    total_tokens: totalTokens,
    counted_tokens: usage ? countedTokens(usage) : 0,
    cost_usd: Number(costUsd.toFixed(6)),
    latency_ms: Math.max(0, Date.now() - startedAtMs),
    models,
    ...(tokenBudget ? { token_budget: tokenBudget } : {}),
    ...(budgetExceeded ? { budget_exceeded: true } : {}),
  };
}
export function countedTokens(usage: UsageState): number {
  let total = 0;
  for (const modelUsage of Object.values(usage.models ?? {})) {
    if (!modelUsage) continue;
    total += (modelUsage.input ?? 0) + (modelUsage.output ?? 0) + (modelUsage.cacheWrite ?? 0);
  }
  return total;
}
export function tokenBudgetReason(budget: number): string {
  return `it reached this division's limit of ${budget.toLocaleString("en-US")} tokens per task`;
}
export async function refuseWhenBudgetSpent({
  context,
  task,
  tokenBudget,
  harness,
  captureUsage,
}: OpenRun): Promise<RunOutcome | undefined> {
  if (tokenBudget !== null) {
    let priorSpent = false;
    try {
      const priorUsage = await harness.usage(context);
      if (countedTokens(priorUsage) >= tokenBudget) {
        const existingRoot = await harness.root(context);
        const existingSub = await existingRoot.commit(
          (tx) => tx.submissionByRequest(existingRoot.id, `conclave:${task.task_id}`),
          context,
        );
        if (existingSub?.status !== "done") {
          priorSpent = true;
        }
      }
    } catch {}
    if (priorSpent) {
      return {
        kind: "failed",
        reason: tokenBudgetReason(tokenBudget),
        usage: await captureUsage(true),
      };
    }
  }
  return undefined;
}
export function usageCapture({
  harness,
  context,
  startedAt,
  tokenBudget,
}: {
  harness: Harness;
  context: Context;
  startedAt: number;
  tokenBudget: number | null;
}) {
  return async (exceeded = false): Promise<TaskUsageSummary> => {
    const raw = await harness.usage(context).catch(() => undefined);
    return summarizeUsage(raw, startedAt, tokenBudget, exceeded);
  };
}
export function usageRecorderFor(
  context: Context,
  root: Conversation,
): (key: string, usage: Usage) => Promise<void> {
  return async (key, usage) => {
    await root.commit(async (tx) => {
      const { models } = await tx.doc(UsageDoc, root.id);
      const sum = models[key];
      if (!sum) {
        models[key] = JSON.parse(JSON.stringify(usage)) as (typeof models)[string];
        return;
      }
      for (const k of ["input", "output", "cacheRead", "cacheWrite", "totalTokens"] as const)
        sum[k] += usage[k];
      for (const k of ["input", "output", "cacheRead", "cacheWrite", "total"] as const)
        sum.cost[k] += usage.cost[k];
    }, context);
  };
}
