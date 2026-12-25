/** Persistent IFC-labeled cross-run memory for autonomous workflow agents. */
import type { JsonValue } from "@earendil-works/chord/json";
import { obj, str, unknown } from "@earendil-works/pi-schema";

import { type CoreClient, CoreHttpError } from "../core.ts";
import type { FeatureTool } from "./index.ts";

async function ask<T>(
  core: CoreClient,
  taskId: string,
  method: "GET" | "POST" | "PUT" | "DELETE",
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

const list: FeatureTool = {
  name: "workflow_state.list",
  description: "List persistent state keys saved by previous runs of this workflow agent.",
  parameters: obj({}),
  replay: "safe",
  label: () => "List workflow memory",
  run: async ({ core, task }) => {
    const out = await ask<{ workflow_id: string; keys: { key: string; updated_at: string }[] }>(
      core,
      task.taskId,
      "GET",
      "/workflow-state",
    );
    return {
      value: out as unknown as JsonValue,
      detail: `${out.keys.length} key${out.keys.length === 1 ? "" : "s"}`,
    };
  },
};

const get: FeatureTool = {
  name: "workflow_state.get",
  description:
    "Read a persistent JSON value saved by a previous run of this workflow agent (for cursors, seen IDs, last contact dates, or baselines).",
  parameters: obj({
    key: str({ description: "State key name (e.g. last_sync_cursor, tracked_clients)", maxLength: 120 }),
  }),
  replay: "safe",
  label: (a) => `Read workflow state: ${String(a.key ?? "")}`,
  run: async ({ core, task }, args) => {
    const key = String(args.key ?? "").trim();
    const out = await ask<{ found: boolean; key: string; value: JsonValue; updated_at?: string }>(
      core,
      task.taskId,
      "GET",
      `/workflow-state/${encodeURIComponent(key)}`,
    );
    return { value: out, detail: out.found ? key : `${key} (not set)` };
  },
};

const set: FeatureTool = {
  name: "workflow_state.set",
  description:
    "Persist a JSON value across runs of this workflow agent (automatically stamped with this run's data labels).",
  parameters: obj({
    key: str({ description: "State key name (letters, digits, '.', '_', ':', '-')", maxLength: 120 }),
    value: unknown({ description: "JSON value to persist (object, array, string, number, or boolean)" }),
  }),
  replay: "safe",
  label: (a) => `Save workflow state: ${String(a.key ?? "")}`,
  run: async ({ core, task }, args) => {
    const key = String(args.key ?? "").trim();
    const out = await ask<{ ok: boolean; key: string; updated_at: string }>(
      core,
      task.taskId,
      "PUT",
      `/workflow-state/${encodeURIComponent(key)}`,
      { value: args.value },
    );
    return { value: out, detail: `Saved ${key}` };
  },
};

const del: FeatureTool = {
  name: "workflow_state.delete",
  description: "Delete a persistent state key for this workflow agent.",
  parameters: obj({
    key: str({ description: "State key name to remove", maxLength: 120 }),
  }),
  replay: "safe",
  label: (a) => `Delete workflow state: ${String(a.key ?? "")}`,
  run: async ({ core, task }, args) => {
    const key = String(args.key ?? "").trim();
    const out = await ask<{ ok: boolean; deleted: boolean; key: string }>(
      core,
      task.taskId,
      "DELETE",
      `/workflow-state/${encodeURIComponent(key)}`,
    );
    return { value: out, detail: `Removed ${key}` };
  },
};

export const WORKFLOW_STATE_TOOLS: FeatureTool[] = [list, get, set, del];
