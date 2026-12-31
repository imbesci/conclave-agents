import type { Context } from "@earendil-works/chord/context";
import type { JsonValue } from "@earendil-works/chord/json";
import {
  type ToolExecutionApi,
  type ToolRegistration,
  defineTool,
  InboxDoc,
} from "@earendil-works/pi-durable";
import { CoreHttpError } from "../../core/errors.ts";
import { type QuestionOutcome } from "../../core/records/tasks.ts";
import type { McpTool } from "../../mcp/types.ts";
import {
  questionCallId,
  isPassing,
  retryDelay,
  refusalText,
  answerForModel,
} from "../../questions/answering.ts";
import { ASK_DESCRIPTION, ASK_PARAMETERS } from "../../questions/parameters.ts";
import {
  ASK_TOOL,
  ASK_FULL_NAME,
  MAX_ASK_TRIES,
  QuestionSettled,
  SETTLE_MARGIN_MS,
} from "../../questions/tool.ts";
import type { Deps } from "../dependencies.ts";
import { handleCore409 } from "../gates/task-stopped.ts";
import type { StepStatus } from "../steps/gates.ts";
import { reportStep } from "../steps/recording.ts";
import { text, type StepLogInfo } from "../steps/summaries.ts";
import { type ConclaveTaskDoc, ConclaveTask, ConclaveSeen } from "../task-documents.ts";

type AskCheckpoint = {
  startedAt: string;
  questionId?: string;
  tries?: number;
};
const WAITING_FOR_ANSWER = "Waiting for an answer";
type Asking = {
  deps: Deps;
  args: unknown;
  api: ToolExecutionApi<JsonValue, AskCheckpoint>;
  context: Context;
  task: Readonly<ConclaveTaskDoc>;
  startedAt: string;
  show: (status: StepStatus, info?: StepLogInfo) => Promise<void> | undefined;
};

async function askInTurn({ deps, args, api, context, task }: Asking): Promise<QuestionOutcome | undefined> {
  const callId = questionCallId(String(api.taskId), args);
  const before = (await api.snapshot(ConclaveSeen, api.conversationId, context))?.asked;
  if (before !== callId) {
    const queued = (await api.snapshot(InboxDoc, api.conversationId, context))?.items ?? [];
    if (queued.some((item) => item.mode === "steer")) return undefined;
    await api.commit(async (tx) => {
      (await tx.doc(ConclaveSeen, api.conversationId)).asked = callId;
    }, context);
  }
  return deps.core.askQuestion(task.taskId, callId, deps.workflowId, args);
}

async function answerFailedAsk({ deps, api, task, startedAt, show }: Asking, err: unknown) {
  const { questionId, tries = 0 } = api.checkpoint ?? {};
  if (isPassing(err) && (questionId || tries < MAX_ASK_TRIES)) {
    await show(questionId ? "waiting" : "running", questionId ? { detail: WAITING_FOR_ANSWER } : {});
    return {
      kind: "sleep" as const,
      until: api.now() + retryDelay(tries),
      checkpoint: { startedAt, tries: tries + 1, ...(questionId ? { questionId } : {}) },
    };
  }
  await show("failed", { error: "The question was not shown." });
  if (err instanceof CoreHttpError && !isPassing(err)) {
    if (err.status === 409 && typeof err.detail === "string")
      return await handleCore409(deps, task.taskId, err);
    return { output: text(refusalText(err)), isError: true };
  }
  return {
    output: text("The question could not be shown. Make a sensible assumption and list it in your result."),
    isError: true,
  };
}

async function answerOutcome({ api, context, startedAt, show }: Asking, outcome: QuestionOutcome) {
  const { questionId, tries = 0 } = api.checkpoint ?? {};
  if (outcome.status === "pending") {
    await show("waiting", { detail: WAITING_FOR_ANSWER });
    const first = !questionId;
    return {
      kind: "sleep" as const,
      ...(first ? { signals: [QuestionSettled.key(outcome.question_id)] } : {}),
      until: first
        ? Math.max(api.now(), Date.parse(outcome.expires_at)) + SETTLE_MARGIN_MS
        : api.now() + retryDelay(tries),
      checkpoint: { startedAt, questionId: outcome.question_id, ...(first ? {} : { tries: tries + 1 }) },
    };
  }
  if (outcome.go_on === false) {
    const reason = (outcome.note ?? "").trim() || "nobody answered the agent's question";
    await api.commit(async (tx) => {
      (await tx.doc(ConclaveSeen, api.conversationId)).stopped = reason;
    }, context);
    await show("failed", { error: "Nobody answered." });
    return {
      output: text(`${reason}\nThe run ends here. Write nothing more.`),
      isError: true,
      control: { terminate: true },
    };
  }
  await show("done", {
    detail: outcome.status === "answered" ? "Answered" : "Went on without an answer",
  });
  return { output: text(JSON.stringify(answerForModel(outcome))) };
}

export function askTool(deps: Deps): ToolRegistration {
  const inTurn = deps.inTurn ?? ((work) => work());
  return defineTool<object, JsonValue, AskCheckpoint>({
    name: ASK_TOOL,
    description: ASK_DESCRIPTION,
    parameters: ASK_PARAMETERS as unknown as McpTool["inputSchema"],
    replay: "safe",
    execute: async (args, api, context) => {
      const task = await api.snapshot(ConclaveTask, api.conversationId, context);
      if (!task?.taskId) return { output: text("This conversation has no Conclave task."), isError: true };
      const startedAt = api.checkpoint?.startedAt ?? new Date(api.now()).toISOString();
      const step = {
        stepId: `${task.rootTaskId || task.taskId}:${String(api.taskId)}`,
        tool: ASK_FULL_NAME,
        label: "Ask a question",
        replaySafe: true,
        startedAt,
      };
      const show = (status: StepStatus, info?: StepLogInfo) =>
        reportStep(deps, task, step, status, info).saved;
      const asking: Asking = { deps, args, api, context, task, startedAt, show };
      const questionId = api.checkpoint?.questionId;

      let outcome: QuestionOutcome | undefined;
      try {
        outcome = questionId
          ? await deps.core.questionOutcome(questionId)
          : await inTurn(() => askInTurn(asking));
        if (!outcome) {
          await show("done", { detail: "Not asked: a message came in first" });
          return {
            output: text(
              "The question was not shown, because someone has just written to you. Read their message first, and ask again only if it leaves the question open.",
            ),
          };
        }
      } catch (err) {
        return await answerFailedAsk(asking, err);
      }
      return await answerOutcome(asking, outcome);
    },
  });
}
