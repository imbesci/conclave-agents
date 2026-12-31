import type { TaskRecord } from "../records/tasks.ts";
import { CoreConnection } from "./connection.ts";

export class CoreTaskCalls extends CoreConnection {
  createTask(
    spaceId: string,
    requestedBy: string,
    role: string,
    threadRootId?: string,
    allowedTools?: string[],
    sourceArtifactIds?: string[],
    checkAnswer?: boolean,
    sourceTaintLabelIds?: number[],
    canAsk?: boolean,
    prompt?: string,
  ): Promise<TaskRecord> {
    const body: Record<string, unknown> = {
      space_id: spaceId,
      requested_by: requestedBy,
      agent_role: role,
    };
    if (threadRootId) body.thread_root_id = threadRootId;
    if (allowedTools && allowedTools.length) body.allowed_tools = allowedTools;
    if (sourceArtifactIds && sourceArtifactIds.length) body.source_artifact_ids = sourceArtifactIds;
    if (sourceTaintLabelIds && sourceTaintLabelIds.length) body.source_taint_label_ids = sourceTaintLabelIds;
    if (checkAnswer) body.check_answer = true;
    if (canAsk) body.can_ask = true;
    if (prompt) body.prompt = prompt;
    return this.ok("POST", "/v1/tasks", body);
  }

  async screenSteer(
    taskId: string,
    author: string,
    text: string,
    mode: "steer" | "follow_up" = "steer",
    steerId?: string,
  ): Promise<{ allowed: boolean; label_ids?: number[]; message_id?: string; untrusted?: boolean }> {
    return this.ok("POST", `/v1/tasks/${encodeURIComponent(taskId)}/steer:screen`, {
      author,
      text,
      mode,
      ...(steerId ? { steer_id: steerId } : {}),
    });
  }

  async emitBusEvent(body: {
    task_id: string;
    event_type: string;
    subject_ref?: string;
    payload?: Record<string, unknown>;
    idempotency_key?: string;
  }): Promise<{ ok: boolean; duplicate?: boolean; bus_event_id?: string; event_type: string }> {
    return this.ok("POST", "/v1/bus-events/emit", body);
  }

  async recordExternalRead(taskId: string, server: string, toolName: string): Promise<void> {
    await this.ok("POST", `/v1/tasks/${encodeURIComponent(taskId)}/reads`, {
      server,
      items: [
        {
          object_ref: `${server}.${toolName}`,
          evidence: {
            untrusted: true,
            kind: "external_mcp",
            tool: `${server}.${toolName}`,
          },
        },
      ],
    });
  }

  createChildTask(
    parentTaskId: string,
    role: string,
    opts: { title?: string; allowedTools?: string[] } = {},
  ): Promise<TaskRecord> {
    return this.ok("POST", "/v1/tasks", {
      parent_task_id: parentTaskId,
      agent_role: role,
      ...(opts.title ? { title: opts.title } : {}),
      ...(opts.allowedTools ? { allowed_tools: opts.allowedTools } : {}),
    });
  }

  getTask(taskId: string): Promise<TaskRecord> {
    return this.ok("GET", `/v1/tasks/${taskId}`);
  }

  reopenTask(taskId: string): Promise<TaskRecord> {
    return this.ok("POST", `/v1/tasks/${taskId}/reopen`, {});
  }

  submitResult(
    taskId: string,
    end: { result: unknown } | { error: string },
    usage?: Record<string, unknown>,
  ): Promise<{ ok: boolean; status: string; error?: string | null }> {
    return this.ok("POST", `/v1/tasks/${taskId}/result`, {
      ...end,
      ...(usage ? { usage } : {}),
    });
  }

  setStatus(
    taskId: string,
    status: "done" | "cancelled" | "failed",
    usage?: Record<string, unknown>,
  ): Promise<unknown> {
    return this.ok("POST", `/v1/tasks/${taskId}/status`, {
      status,
      ...(usage ? { usage } : {}),
    });
  }

  setAutoTitle(
    taskId: string,
    title: string,
    timeoutMs = 30000,
  ): Promise<{ updated: boolean; space_id: string; name: string }> {
    return this.ok("POST", `/v1/tasks/${encodeURIComponent(taskId)}/auto-title`, { title }, timeoutMs);
  }

  deliver(
    taskId: string,
    body: Record<string, unknown>,
    author: string,
    failed = false,
    usage?: Record<string, unknown>,
  ): Promise<{ delivered_to: string; space_id: string; message_id: string }> {
    return this.ok("POST", `/v1/tasks/${taskId}/deliver`, {
      body,
      author,
      ...(failed ? { failed: true } : {}),
      ...(usage ? { usage } : {}),
    });
  }

  labelSet(taskId: string): Promise<{ label_ids: number[] }> {
    return this.ok("GET", `/v1/tasks/${taskId}/label-set`);
  }

  async pushStream(
    taskId: string,
    event: {
      kind: "token" | "thinking" | "writing" | "activity" | "steer" | "clear";
      seq?: number;
      role?: string;
      child_task_id?: string;
      title?: string;
      started_at?: string;
      ended_at?: string;
      text?: string;
      delta?: string;
      thinking?: string;
      reset?: boolean;
      step_id?: string;
      tool?: string;
      label?: string;
      status?: string;
      args_preview?: string;
      detail?: string;
      error?: string;
      steer_id?: string;
      author?: string;
      applied?: boolean;
      mode?: "steer" | "follow_up";
      lines?: number;
      chars?: number;
      preview?: string;
    },
  ): Promise<void> {
    try {
      await fetch(`${this.sessionUrl}/v1/tasks/${taskId}/stream`, {
        method: "POST",
        headers: { "content-type": "application/json", ...this.headers() },
        body: JSON.stringify(event),
        signal: AbortSignal.timeout(5000),
      });
    } catch {}
  }
}
