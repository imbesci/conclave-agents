/** Emit canonical Event Bus events to chain downstream autonomous workflows cleanly (loop-depth guarded by core). */
import type { JsonValue } from "@earendil-works/chord/json";
import { obj, opt, str, unknown } from "@earendil-works/pi-schema";

import { CoreHttpError } from "../core.ts";
import type { FeatureTool } from "./index.ts";

const emit: FeatureTool = {
  name: "events.emit",
  description:
    "Emit a canonical event onto the Conclave Event Bus so downstream workflow agents can react to findings " +
    "(automatically inherits this run's IFC data labels and enforces loop-depth caps).",
  parameters: obj({
    event_type: str({
      description: "Canonical event name (lowercase, e.g. competitor.announcement, fee.precedent_extracted)",
      maxLength: 96,
    }),
    subject_ref: opt(str({ description: "Entity or record identifier (e.g. company or deal name)", maxLength: 200 })),
    payload: opt(unknown({ description: "Structured JSON object describing the event" })),
    idempotency_key: opt(str({ description: "Optional deduplication key", maxLength: 200 })),
  }),
  replay: "unsafe",
  label: (a) => `Emit event: ${String(a.event_type ?? "")}`,
  run: async ({ core, task }, args) => {
    try {
      const out = await core.emitBusEvent({
        task_id: task.taskId,
        event_type: String(args.event_type ?? ""),
        subject_ref: typeof args.subject_ref === "string" ? args.subject_ref : "",
        payload:
          args.payload && typeof args.payload === "object" && !Array.isArray(args.payload)
            ? (args.payload as Record<string, unknown>)
            : {},
        idempotency_key: typeof args.idempotency_key === "string" ? args.idempotency_key : "",
      });
      return { value: out as unknown as JsonValue, detail: String(args.event_type ?? "") };
    } catch (err) {
      if (err instanceof CoreHttpError && err.status !== 409 && typeof err.detail === "string") {
        throw new Error(err.detail);
      }
      throw err;
    }
  },
};

export const EVENT_TOOLS: FeatureTool[] = [emit];
