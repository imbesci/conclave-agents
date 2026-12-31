import type { JsonValue } from "@earendil-works/chord/json";
import { createHash } from "node:crypto";
import type { CoreClient } from "../core/client/client.ts";
import { CoreHttpError } from "../core/errors.ts";
import type { QuestionOutcome } from "../core/records/tasks.ts";

export function questionCallId(piTaskId: string, args: unknown): string {
  return `${piTaskId}:${createHash("sha256")
    .update(JSON.stringify(args ?? null))
    .digest("hex")
    .slice(0, 12)}`;
}

export function piTaskOf(callId: string): string {
  return callId.split(":", 1)[0]!;
}

export function isPassing(err: unknown): boolean {
  if (!(err instanceof CoreHttpError)) return true;
  return err.status >= 500 || [401, 408, 429].includes(err.status);
}

export function retryDelay(tries: number): number {
  return Math.min(60000, 5000 * 2 ** Math.min(tries, 6));
}

export function refusalText(err: CoreHttpError): string {
  const detail = err.detail as { reason?: unknown; problems?: unknown } | string | undefined;
  if (err.status === 404) {
    return "Questions aren't available here. Make the assumption that suits the request best and list it in your result.";
  }
  if (typeof detail === "object" && detail && typeof detail.reason === "string") {
    const problems = Array.isArray(detail.problems)
      ? detail.problems.filter((p) => typeof p === "string")
      : [];
    return [detail.reason, ...problems.map((p) => `- ${p}`)].join("\n");
  }
  return `The question was not shown: ${typeof detail === "string" ? detail : "it wasn't accepted"}. Make a sensible assumption and list it in your result.`;
}

export function answerForModel(o: QuestionOutcome): JsonValue {
  return {
    status: o.status,
    question: o.question ?? "",
    ...(o.answered_by ? { answered_by: o.answered_by } : {}),
    ...(o.answer !== undefined && o.answer !== null ? { answer: o.answer } : {}),
    ...(o.note ? { note: o.note } : {}),
  };
}
const MAX_MESSAGE = 5000;

export async function answerWithMessage(
  core: CoreClient,
  taskId: string,
  author: string,
  text: string,
): Promise<{ closed: boolean; taken: boolean }> {
  const { closed } = await core.questionMessage(taskId, author, text.slice(0, MAX_MESSAGE));
  return { closed, taken: closed && text.length <= MAX_MESSAGE };
}
