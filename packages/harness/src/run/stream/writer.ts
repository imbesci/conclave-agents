import type { StreamEvent } from "../../core/records/stream-events.ts";
import type { OpenRun, RunFlags, WritingState } from "../state.ts";
import type { Conversation } from "@earendil-works/pi-durable";
import type { StreamProgress } from "../state.ts";
import { WRITING_EVERY_MS, writingOf } from "./writing-preview.ts";
import type { TaskRecord } from "../../core/records/tasks.ts";
import type { RunDeps } from "../types.ts";
import type { AgentDefinition } from "@conclave/agent-defs";

type CreateStreamQueueOptions = {
  task: TaskRecord;
  progress: WritingState;
  deps: RunDeps;
  def: AgentDefinition;
  run: RunFlags;
};

function createStreamQueue({ task, progress, deps, def, run }: CreateStreamQueueOptions) {
  const stream: StreamProgress = {
    lastSeq: 0,
    lastSentText: "",
    lastSentThinking: "",
    pendingText: "",
    pendingThinking: "",
    lastSentWriting: "",
    writingSentAt: 0,
  };
  const nextSeq = () => (stream.lastSeq = Math.max(stream.lastSeq + 1, Date.now() * 1000));

  const enqueueStream = (ev: StreamEvent) => {
    void deps.core.pushStream?.(task.root_task_id, ev);
  };
  const flushStream = () => {
    run.streamFlushTimer = undefined;
    if (stream.pendingText !== stream.lastSentText && stream.pendingText.length > 0) {
      const isAppend = stream.pendingText.startsWith(stream.lastSentText);
      const delta = isAppend ? stream.pendingText.slice(stream.lastSentText.length) : stream.pendingText;
      const reset = stream.lastSentText.length > 0 && !isAppend;
      stream.lastSentText = stream.pendingText;
      enqueueStream({
        kind: "token",
        seq: nextSeq(),
        role: def.role,
        text: stream.pendingText,
        delta,
        ...(reset ? { reset: true } : {}),
      });
    }
    if (stream.pendingThinking !== stream.lastSentThinking && stream.pendingThinking.length > 0) {
      const isAppend = stream.pendingThinking.startsWith(stream.lastSentThinking);
      const delta = isAppend
        ? stream.pendingThinking.slice(stream.lastSentThinking.length)
        : stream.pendingThinking;
      const reset = stream.lastSentThinking.length > 0 && !isAppend;
      stream.lastSentThinking = stream.pendingThinking;
      enqueueStream({
        kind: "thinking",
        seq: nextSeq(),
        role: def.role,
        thinking: stream.pendingThinking,
        delta,
        ...(reset ? { reset: true } : {}),
      });
    }
    const writing = progress.pendingWriting
      ? `${progress.pendingWriting.tool}:${progress.pendingWriting.lines}:${progress.pendingWriting.chars}`
      : "";
    if (progress.pendingWriting && writing !== stream.lastSentWriting) {
      const wait = stream.writingSentAt + WRITING_EVERY_MS - Date.now();
      if (wait > 0) {
        run.streamFlushTimer = setTimeout(flushStream, wait);
      } else {
        stream.lastSentWriting = writing;
        stream.writingSentAt = Date.now();
        enqueueStream({ kind: "writing", seq: nextSeq(), role: def.role, ...progress.pendingWriting });
      }
    }
  };
  const scheduleFlush = () => {
    if (!run.streamFlushTimer) {
      run.streamFlushTimer = setTimeout(flushStream, 45);
    }
  };
  return { stream, nextSeq, enqueueStream, scheduleFlush };
}

function createStreamWriter({
  task,
  progress,
  deps,
  def,
  run,
}: Pick<OpenRun, "task" | "progress" | "deps" | "def" | "run">) {
  const { stream, nextSeq, enqueueStream, scheduleFlush } = createStreamQueue({
    task,
    progress,
    deps,
    def,
    run,
  });
  const handleView = (view: { docs: Readonly<Record<string, unknown>> }) => {
    const liveDoc = view.docs["pi.live"] as
      | {
          generation?: {
            message?: {
              content?: {
                type?: string;
                text?: string;
                thinking?: string;
                name?: string;
                arguments?: unknown;
              }[];
            };
          };
        }
      | undefined;
    const blocks = liveDoc?.generation?.message?.content;
    if (!Array.isArray(blocks)) {
      progress.pendingWriting = undefined;
      stream.lastSentWriting = "";
      return;
    }
    const txt = blocks
      .filter((b) => b?.type === "text" && typeof b.text === "string")
      .map((b) => b.text!)
      .join("");
    const thk = blocks
      .filter((b) => b?.type === "thinking" && typeof b.thinking === "string")
      .map((b) => b.thinking!)
      .join("");
    if (txt && txt !== stream.pendingText) {
      stream.pendingText = txt;
      scheduleFlush();
    }
    if (thk && thk !== stream.pendingThinking) {
      stream.pendingThinking = thk;
      scheduleFlush();
    }
    const last = blocks.at(-1);
    progress.pendingWriting =
      last?.type === "toolCall" && last.name ? writingOf(last.name, last.arguments) : undefined;
    if (progress.pendingWriting) scheduleFlush();
    else stream.lastSentWriting = "";
  };
  return { nextSeq, enqueueStream, handleView };
}
export async function streamConversation({
  context,
  task,
  progress,
  deps,
  def,
  harness,
  run,
  root,
}: OpenRun & { root: Conversation }) {
  const { nextSeq, enqueueStream, handleView } = createStreamWriter({ task, progress, deps, def, run });
  const obs = await harness
    .observeConversation(
      root.id,
      {
        advance(call) {
          if (call.kind === "value") handleView(call.value);
        },
        end() {},
      },
      context,
      { min: 1, max: 2 },
    )
    .catch(() => undefined);
  if (obs) {
    handleView(obs.value);
    run.detachObserver = () => obs.detach();
  }
  return { nextSeq, enqueueStream };
}
