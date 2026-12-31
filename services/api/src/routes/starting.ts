import { chatRun, agent } from "@conclave/agent-defs";
import {
  type ThinkingLevel,
  isValidThinkingLevel,
  isEnabledModel,
  MAX_TITLE_PROMPT_CHARS,
} from "@conclave/harness";
import { startTask, startSessionTitle, startMemoryExtract } from "@conclave/worker";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { Deps } from "../http/dependencies.ts";
import { json, send } from "../http/json.ts";
import { apiLog } from "../http/log.ts";

export async function readTaskStart(
  req: IncomingMessage,
  res: ServerResponse<IncomingMessage> & { req: IncomingMessage },
) {
  let b: any;
  try {
    b = await json(req);
  } catch {
    send(res, 400, { detail: "invalid JSON body" });
    return undefined;
  }
  if (!b.space_id || !b.requested_by) {
    send(res, 400, {
      detail: "space_id and requested_by are required",
    });
    return undefined;
  }
  const asked = b.role ?? "lead";
  const { role, mode } = chatRun(String(asked));
  try {
    agent(role);
  } catch {
    send(res, 400, { detail: `unknown agent role ${asked}` });
    return undefined;
  }
  let modelId: string | undefined;
  if (b.model_id !== undefined && b.model_id !== null && String(b.model_id).trim() !== "") {
    if (typeof b.model_id !== "string") {
      send(res, 400, { detail: "model_id must be a string" });
      return undefined;
    }
    modelId = b.model_id.trim();
  }
  let thinkingLevel: ThinkingLevel | undefined;
  if (b.thinking_level !== undefined && b.thinking_level !== null && String(b.thinking_level).trim() !== "") {
    const rawThinking = String(b.thinking_level).trim();
    if (!isValidThinkingLevel(rawThinking)) {
      send(res, 400, {
        detail: `invalid thinking_level "${rawThinking}"`,
      });
      return undefined;
    }
    thinkingLevel = rawThinking;
  }
  return { b, role, mode, modelId, thinkingLevel };
}
type CreateAndStartTaskOptions = {
  deps: Deps;
  res: ServerResponse<IncomingMessage> & { req: IncomingMessage };
  b: any;
  role: string;
  mode: "sandbox" | "research" | "audit" | undefined;
  modelId: string | undefined;
  thinkingLevel: ThinkingLevel | undefined;
};

async function createAndStartTask({
  deps,
  res,
  b,
  role,
  mode,
  modelId,
  thinkingLevel,
}: CreateAndStartTaskOptions) {
  let sourceTaintLabelIds: number[] | undefined;
  if (b.source_taint_label_ids !== undefined && b.source_taint_label_ids !== null) {
    if (
      !Array.isArray(b.source_taint_label_ids) ||
      !b.source_taint_label_ids.every(
        (x: unknown): x is number => typeof x === "number" && Number.isSafeInteger(x) && x >= 0,
      )
    ) {
      return send(res, 400, {
        detail: "source_taint_label_ids must be an array of non-negative integers",
      });
    }
    sourceTaintLabelIds = b.source_taint_label_ids;
  }
  const promptText = String(b.prompt ?? "");
  const task = await deps.core.createTask(
    b.space_id,
    b.requested_by,
    role,
    b.thread_root_id,
    Array.isArray(b.allowed_tools) ? b.allowed_tools : undefined,
    Array.isArray(b.source_artifact_ids)
      ? b.source_artifact_ids.filter((x: unknown): x is string => typeof x === "string")
      : undefined,
    b.check_answer === true,
    sourceTaintLabelIds,
    b.can_ask === true,
    promptText || undefined,
  );
  let workflowId: string;
  try {
    workflowId = await startTask(deps.temporal, task.task_id, promptText, {
      modelId,
      thinkingLevel,
      mode,
    });
  } catch (err) {
    await deps.core.setStatus(task.task_id, "failed").catch(() => undefined);
    throw err;
  }
  const rawTitlePrompt =
    typeof b.title_prompt === "string" && b.title_prompt.trim() ? b.title_prompt.trim() : promptText.trim();
  if (task.auto_title && rawTitlePrompt) {
    void startSessionTitle(deps.temporal, {
      rootTaskId: task.task_id,
      prompt: rawTitlePrompt.slice(0, MAX_TITLE_PROMPT_CHARS),
      ...(modelId ? { modelId } : {}),
    }).catch((err) => {
      apiLog.warn(`session title workflow failed to start for ${task.task_id}`, {
        event: "api.session_title_start_failed",
        fields: { task_id: task.task_id },
        error: err,
      });
    });
  }
  if (!String(b.requested_by).startsWith("svc:") && promptText.trim().length >= 12) {
    void startMemoryExtract(
      deps.temporal,
      {
        rootTaskId: task.task_id,
        userText: "",
        extractKey: `prompt:${task.task_id}`,
        ...(modelId ? { modelId } : {}),
      },
      "prompt",
    ).catch(() => undefined);
  }
  return send(res, 201, {
    task_id: task.task_id,
    workflow_id: workflowId,
    epoch: task.epoch,
    ...(modelId ? { model_id: modelId } : {}),
    ...(thinkingLevel ? { thinking_level: thinkingLevel } : {}),
  });
}

export async function startNewTask({
  deps,
  res,
  b,
  role,
  mode,
  modelId,
  thinkingLevel,
}: {
  deps: Deps;
  res: ServerResponse<IncomingMessage> & { req: IncomingMessage };
  b: any;
  role: string;
  mode: "sandbox" | "research" | "audit" | undefined;
  modelId: string | undefined;
  thinkingLevel: ThinkingLevel | undefined;
}) {
  if (modelId) {
    const rtCfg = await deps.core.runtimeConfig(30000, 0).catch(() => undefined);
    if (!rtCfg) {
      return send(res, 503, {
        detail: "Couldn't check which models are enabled. Try again in a moment.",
      });
    }
    if (!isEnabledModel(modelId, rtCfg)) {
      return send(res, 400, {
        detail: `The model "${modelId}" isn't enabled here. Pick one of the models in the list, or use the default.`,
      });
    }
  }
  return createAndStartTask({ deps, res, b, role, mode, modelId, thinkingLevel });
}
