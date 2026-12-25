/** Daily Digest feed tools: publish relevance-scored items and inspect user dismissal/save feedback. */
import type { JsonValue } from "@earendil-works/chord/json";
import { arr, int, obj, opt, str } from "@earendil-works/pi-schema";

import { type CoreClient, CoreHttpError } from "../core.ts";
import type { FeatureTool } from "./index.ts";

async function ask<T>(
  core: CoreClient,
  taskId: string,
  method: "GET" | "POST",
  path: string,
  body?: unknown,
): Promise<T> {
  try {
    return await core.taskCall<T>(taskId, method, path, body);
  } catch (err) {
    if (err instanceof CoreHttpError && err.status !== 409 && typeof err.detail === "string") {
      throw new Error(err.detail);
    }
    throw err;
  }
}

const publish: FeatureTool = {
  name: "digest.publish",
  description:
    "Publish a relevance-scored article or intelligence item to the Daily Digest feed, with a suggested next step and 1-click prompt. " +
    "Score honestly from 0 to 100 so users can dial their feed sensitivity up or down.",
  parameters: obj({
    title: str({ description: "Headline of the article or update", maxLength: 240 }),
    summary: str({ description: "Concise 2-4 sentence summary of why this matters", maxLength: 3000 }),
    relevance_score: int({ description: "Relevance score from 0 (irrelevant) to 100 (critical)" }),
    source_name: opt(str({ description: "Publication or source name (e.g. FT, Bloomberg, DealCloud)", maxLength: 120 })),
    source_url: opt(str({ description: "Source article URL (http:// or https://)", maxLength: 1000 })),
    tags: opt(arr(str({ maxLength: 40 }), { description: "Topic/company tags", maxItems: 15 })),
    suggested_action: opt(str({ description: "Short button label for the suggested next step", maxLength: 200 })),
    suggested_prompt: opt(
      str({
        description: "Ready-to-run Conclave chat prompt when the user clicks the suggested action",
        maxLength: 2000,
      }),
    ),
    dedupe_key: opt(str({ description: "Stable key (e.g. article URL or ID) to avoid duplicate items", maxLength: 200 })),
  }),
  replay: "safe",
  label: (a) => `Publish digest: ${String(a.title ?? "").slice(0, 60)}`,
  run: async ({ core, task }, args) => {
    const out = await ask<{ ok: boolean; item_id: string; relevance_score: number }>(
      core,
      task.taskId,
      "POST",
      "/digest",
      args,
    );
    return { value: out, detail: `Score ${out.relevance_score}/100` };
  },
};

const feedback: FeatureTool = {
  name: "digest.feedback",
  description:
    "Read recent user feedback (saved, acted, or dismissed items) on this room's Daily Digest feed to calibrate relevance scoring.",
  parameters: obj({
    limit: opt(int({ description: "Max feedback entries to return (default 30, max 50)" })),
  }),
  replay: "safe",
  label: () => "Check digest feedback",
  run: async ({ core, task }, args) => {
    const lim = typeof args.limit === "number" ? Math.max(1, Math.min(50, Math.round(args.limit))) : 30;
    const out = await ask<{ feedback: JsonValue[] }>(core, task.taskId, "GET", `/digest/feedback?limit=${lim}`);
    return {
      value: out,
      detail: `${out.feedback.length} feedback signal${out.feedback.length === 1 ? "" : "s"}`,
    };
  },
};

export const DIGEST_TOOLS: FeatureTool[] = [publish, feedback];
