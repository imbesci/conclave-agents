import type { JsonValue } from "@earendil-works/chord/json";
import { type ToolRegistration, defineTool } from "@earendil-works/pi-durable";
import type { McpTool } from "../../mcp/types.ts";
import { text } from "../steps/summaries.ts";
import { ConclaveSeen } from "../task-documents.ts";

export const SUBMIT_RESULT = "submit_result";
export function submitResultTool(schema: Record<string, unknown>): ToolRegistration {
  return defineTool<object, JsonValue>({
    name: SUBMIT_RESULT,
    description:
      "Submit your final answer in the required structure. Call this exactly once, when you are finished; nothing else you write is read.",
    parameters: schema as McpTool["inputSchema"],
    replay: "safe",
    execute: async (args, api, context) => {
      await api.commit(async (tx) => {
        const seen = await tx.doc(ConclaveSeen, api.conversationId);
        seen.result = args as JsonValue;
      }, context);
      return { output: text("Submitted."), control: { terminate: true } };
    },
  });
}
