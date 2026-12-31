import type { JsonValue } from "@earendil-works/chord/json";
import type { ToolRegistration } from "@earendil-works/pi-durable";
import type { CoreClient } from "../core/client/client.ts";

export type WordsIf = { tool: string; text: string };

export type FeatureTool = {
  name: string;
  description: string;
  descriptionIf?: WordsIf[];
  parameters: ToolRegistration["parameters"];
  replay: "safe" | "unsafe";
  label: (args: Record<string, unknown>) => string;
  gateArgs?: (args: Record<string, unknown>) => Record<string, unknown>;
  logAs?: string;
  argsPreview?: (args: Record<string, unknown>) => string | undefined;
  run: (
    ctx: {
      core: CoreClient;
      task: { taskId: string; rootTaskId: string; role: string; spaceId: string; requestedBy: string };
      callId: string;
    },
    args: Record<string, unknown>,
  ) => Promise<{
    value: JsonValue;
    detail?: string;
    labelIds?: number[];
    artifactIds?: string[];
    names?: string;
  }>;
};

export type AgentToolManifestEntry = {
  name: string;
  description: string;
  description_if?: WordsIf[];
  replay: "safe" | "unsafe";
  method: "GET" | "POST" | "PUT" | "DELETE";
  path: string;
  parameters: Record<string, unknown>;
  required_path_param?: string;
  required_path_hint?: string;
  body_fields?: string[];
  query_map?: Record<string, string>;
  query_bool?: string[];
  query_int?: Record<string, [number, number, number]>;
  include_call_id?: boolean;
  log_as?: string;
  unwrap_field?: string;
  returns_artifact?: boolean;
  error_subject?: string;
  detail_mode?: string;
  label_template?: string;
};
