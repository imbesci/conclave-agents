import type { WidgetReadResult } from "../records/widgets.ts";
import { CoreQuestionCalls } from "./questions.ts";

export class CoreWidgetCalls extends CoreQuestionCalls {
  async getAgentToolsManifest(): Promise<{ version: number; tools: Record<string, unknown>[] }> {
    return this.ok("GET", "/v1/agent-tools/manifest", undefined, 5000);
  }

  beginWidgetReads(ask: { viewer: string; widget_ids?: string[]; force?: boolean; preview?: unknown }) {
    return this.ok<{
      task_id: string | null;
      reads: { key: string; server: string; tool: string; args: Record<string, unknown> }[];
    }>("POST", "/v1/widget-reads", ask);
  }

  endWidgetReads(taskId: string, results: WidgetReadResult[]) {
    return this.ok<{ ok: boolean }>("POST", `/v1/widget-reads/${encodeURIComponent(taskId)}/done`, {
      results,
    });
  }
}
