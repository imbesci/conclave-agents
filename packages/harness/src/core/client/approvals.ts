import { CoreHttpError } from "../errors.ts";
import type { CalculatorPromotionRecord } from "../records/calculators.ts";
import type { FeatureRequestRecord } from "../records/feature-requests.ts";
import type { MemoryChangeRequestRecord } from "../records/memory.ts";
import { CoreTaskCalls } from "./tasks.ts";

export class CoreApprovalCalls extends CoreTaskCalls {
  async checkToolApproval(
    taskId: string,
    tool: string,
    args: Record<string, unknown>,
    callId?: string,
  ): Promise<{
    status: "ok" | "approval_required" | "approved" | "declined" | "blocked";
    approval_id?: string;
    reason?: string;
  }> {
    const payload: Record<string, unknown> = { task_id: taskId, tool, args };
    if (callId) payload.call_id = callId;
    const { status, data } = await this.request<{
      status?: string;
      approval_id?: string;
      reason?: string;
      detail?: unknown;
    }>("POST", `${this.sessionUrl}/v1/tasks/check-tool-approval`, payload);
    if (status < 200 || status >= 300) {
      throw new CoreHttpError(
        status,
        data?.detail ?? data,
        `core check-tool-approval failed: ${status} ${JSON.stringify(data)}`,
      );
    }
    const valid = new Set(["ok", "approval_required", "approved", "declined", "blocked"]);
    if (!data?.status || !valid.has(data.status)) {
      throw new Error(`core check-tool-approval returned invalid status: ${JSON.stringify(data)}`);
    }
    return {
      status: data.status as "ok" | "approval_required" | "approved" | "declined" | "blocked",
      approval_id: data.approval_id,
      reason: data.reason,
    };
  }

  async getFeatureRequest(requestId: string): Promise<FeatureRequestRecord> {
    return this.ok("GET", `/v1/feature-requests/${encodeURIComponent(requestId)}`);
  }

  async notifyFeatureRequest(requestId: string, reminder = false): Promise<{ notified: string[] }> {
    return this.ok("POST", `/v1/feature-requests/${encodeURIComponent(requestId)}/notify`, {
      reminder,
    });
  }

  async applyFeatureRequest(requestId: string): Promise<FeatureRequestRecord> {
    return this.ok("POST", `/v1/feature-requests/${encodeURIComponent(requestId)}/apply`, {});
  }

  async revertFeatureRequest(requestId: string): Promise<FeatureRequestRecord> {
    return this.ok("POST", `/v1/feature-requests/${encodeURIComponent(requestId)}/revert`, {});
  }

  async expireFeatureRequest(requestId: string): Promise<FeatureRequestRecord> {
    return this.ok("POST", `/v1/feature-requests/${encodeURIComponent(requestId)}/expire`, {});
  }

  async getCalculatorPromotion(requestId: string): Promise<CalculatorPromotionRecord> {
    return this.ok("GET", `/v1/internal/calculator-promotions/${encodeURIComponent(requestId)}`);
  }

  async notifyCalculatorPromotion(requestId: string, reminder = false): Promise<{ notified: string[] }> {
    return this.ok("POST", `/v1/internal/calculator-promotions/${encodeURIComponent(requestId)}/notify`, {
      reminder,
    });
  }

  async applyCalculatorPromotion(requestId: string): Promise<CalculatorPromotionRecord> {
    return this.ok("POST", `/v1/internal/calculator-promotions/${encodeURIComponent(requestId)}/apply`, {});
  }

  async expireCalculatorPromotion(requestId: string): Promise<CalculatorPromotionRecord> {
    return this.ok("POST", `/v1/internal/calculator-promotions/${encodeURIComponent(requestId)}/expire`, {});
  }

  async getMemoryChangeRequest(requestId: string): Promise<MemoryChangeRequestRecord> {
    return this.ok("GET", `/v1/internal/memory-change-requests/${encodeURIComponent(requestId)}`);
  }

  async notifyMemoryChangeRequest(requestId: string, reminder = false): Promise<{ notified: string[] }> {
    return this.ok("POST", `/v1/internal/memory-change-requests/${encodeURIComponent(requestId)}/notify`, {
      reminder,
    });
  }

  async applyMemoryChangeRequest(requestId: string): Promise<MemoryChangeRequestRecord> {
    return this.ok("POST", `/v1/internal/memory-change-requests/${encodeURIComponent(requestId)}/apply`, {});
  }

  async expireMemoryChangeRequest(requestId: string): Promise<MemoryChangeRequestRecord> {
    return this.ok("POST", `/v1/internal/memory-change-requests/${encodeURIComponent(requestId)}/expire`, {});
  }

  getApproval(approvalId: string): Promise<{
    approval_id: string;
    task_id: string;
    status: string;
    approver: string;
    traceparent?: string | null;
  }> {
    return this.ok("GET", `/v1/approvals/${approvalId}`);
  }
}
