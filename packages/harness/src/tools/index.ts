/**
 * Agent tools that belong to one feature and are answered by core, such as creating a monitor from a chat.
 *
 * Each feature keeps its tools in its own file here and adds them to `FEATURE_TOOLS`. The extension wraps every one in
 * the same steps as the built-in tools: the conversation's task, the approval gate, the activity log, the labels seen,
 * and the stop on a cancelled task. A role only gets the tool if its definition in `@conclave/agent-defs` lists it.
 */
import type { JsonValue } from "@earendil-works/chord/json";
import type { ToolRegistration } from "@earendil-works/pi-durable";

import type { CoreClient } from "../core.ts";
import { DIAGRAM_TOOLS } from "./diagrams.ts";
import { DIGEST_TOOLS } from "./digest.ts";
import { EVENT_TOOLS } from "./events.ts";
import { GRIDS_TOOLS } from "./grids.ts";
import { monitorTools } from "./monitors.ts";
import { SCENARIO_TOOLS } from "./scenarios.ts";
import { WORKFLOW_STATE_TOOLS } from "./workflow-state.ts";

export type FeatureTool = {
  /** `server.name`, e.g. `monitors.create`. The model sees `monitors__create`. */
  name: string;
  description: string;
  /** Built with `obj(...)` from `@earendil-works/pi-schema`. */
  parameters: ToolRegistration["parameters"];
  /** `safe` only when running it twice changes nothing. */
  replay: "safe" | "unsafe";
  /** What the activity log shows, in plain words. */
  label: (args: Record<string, unknown>) => string;
  run: (
    ctx: { core: CoreClient; task: { taskId: string; rootTaskId: string; role: string; spaceId: string; requestedBy: string }; callId: string },
    args: Record<string, unknown>,
  ) => Promise<{
    /** What the model reads. */
    value: JsonValue;
    /** Short outcome for the activity log. */
    detail?: string;
    labelIds?: number[];
    artifactIds?: string[];
  }>;
};

export const FEATURE_TOOLS: FeatureTool[] = [
  ...SCENARIO_TOOLS,
  ...DIAGRAM_TOOLS,
  ...GRIDS_TOOLS,
  ...monitorTools,
  ...WORKFLOW_STATE_TOOLS,
  ...DIGEST_TOOLS,
  ...EVENT_TOOLS,
];
