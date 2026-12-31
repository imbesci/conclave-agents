import { BrokerUnavailable, MintDenied } from "../errors.ts";
import { CoreWidgetCalls } from "./widgets.ts";

export class CoreClient extends CoreWidgetCalls {
  async mint(
    taskId: string,
    tool: string,
    approvalId?: string,
    callId?: string,
    args?: Record<string, unknown>,
  ): Promise<string> {
    const payload: Record<string, unknown> = { task_id: taskId, tool };
    if (approvalId) payload.approval_id = approvalId;
    if (callId) payload.call_id = callId;
    if (args) payload.args = args;
    const { status, data } = await this.request<{
      token?: string;
      detail?: unknown;
    }>("POST", `${this.brokerUrl}/v1/task-tokens`, payload);
    if (status === 200 && data?.token) return data.token;
    const detail = data?.detail as { reason?: string } | string | undefined;
    const reason = typeof detail === "string" ? detail : (detail?.reason ?? `refused (${status})`);
    if (![400, 403, 404, 409].includes(status)) {
      throw new BrokerUnavailable(`the token service did not answer (${status})`);
    }
    const stopped = /task is (cancelled|done|failed)|entitlement change/.test(reason);
    throw new MintDenied(reason, stopped);
  }
}
