import type { AssistantMessage, Models, Model, Api, Usage } from "@earendil-works/pi-ai";
import type { TelemetryContext } from "@earendil-works/pi-telemetry";
import { INSTRUCTIONS, MAX_SUMMARY_TOKENS, SYSTEM_PROMPT } from "./prompt.ts";
import { partSize, splitTranscript } from "./transcript.ts";

function answerOf(message: AssistantMessage): string | undefined {
  if (message.stopReason !== "stop") return undefined;
  const answer = message.content
    .flatMap((c) => (c.type === "text" ? [c.text] : []))
    .join("\n")
    .trim();
  return answer || undefined;
}
const DEFAULT_PARALLEL_CHUNKS = 4;

async function mapConcurrent<T, R>(
  items: readonly T[],
  limit: number,
  signal: AbortSignal | undefined,
  worker: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let nextIdx = 0;
  const runWorker = async () => {
    while (nextIdx < items.length) {
      if (signal?.aborted) return;
      const idx = nextIdx++;
      results[idx] = await worker(items[idx]!, idx);
    }
  };
  await Promise.all(Array.from({ length: Math.min(Math.max(1, limit), items.length) }, () => runWorker()));
  return results;
}
export type SummarizeOpts = {
  models: Pick<Models, "completeSimple">;
  model: Model<Api>;
  fallbackModel?: Model<Api>;
  reduceModel?: Model<Api>;
  now: number;
  focus?: string;
  standingCorrections?: readonly string[];
  signal?: AbortSignal;
  onUsage?: (key: string, usage: Usage) => Promise<void>;
  telemetry?: TelemetryContext;
  maxConcurrency?: number;
};

type CompleteOne = (
  targetModel: Model<Api>,
  text: string,
  attrs: Record<string, string | number>,
  callSignal?: AbortSignal | undefined,
) => Promise<string | undefined>;

async function foldParts(
  completeOne: CompleteOne,
  focus: string,
  targetModel: Model<Api>,
  chunks: readonly string[],
  tag: string,
): Promise<string | undefined> {
  let checkpoint: string | undefined;
  for (const [i, part] of chunks.entries()) {
    const text = [
      ...(checkpoint
        ? [
            `<checkpoint_so_far>\n${checkpoint}\n</checkpoint_so_far>`,
            "The checkpoint above covers everything before this part. Keep all of it, and add what this part brings:",
          ]
        : []),
      `<${tag} part="${i + 1}" of="${chunks.length}">\n${part}\n</${tag}>`,
      `${INSTRUCTIONS}${focus}`,
    ].join("\n\n");
    checkpoint = await completeOne(targetModel, text, {
      "conclave.part": i + 1,
      "conclave.parts": chunks.length,
      "conclave.phase": tag,
    });
    if (!checkpoint) return undefined;
  }
  return checkpoint;
}

async function summarizeInParts({
  model,
  reduceModel,
  opts,
  parts,
  focus,
  completeOne,
}: {
  model: Model<Api>;
  reduceModel: Model<Api>;
  opts: SummarizeOpts;
  parts: string[];
  focus: string;
  completeOne: CompleteOne;
}): Promise<string | undefined> {
  if (parts.length <= 2) {
    return foldParts(completeOne, focus, model, parts, "conversation");
  }
  const concurrency = opts.maxConcurrency ?? DEFAULT_PARALLEL_CHUNKS;
  const mapAbort = new AbortController();
  const mapSignal = opts.signal ? AbortSignal.any([opts.signal, mapAbort.signal]) : mapAbort.signal;
  let hasMapError = false;
  let mapError: unknown;
  let mapEmpty = false;
  const partials = await mapConcurrent(parts, concurrency, mapSignal, async (part, i) => {
    if (mapSignal.aborted) return undefined;
    const text = [
      `<conversation part="${i + 1}" of="${parts.length}">\n${part}\n</conversation>`,
      `${INSTRUCTIONS}${focus}`,
    ].join("\n\n");
    try {
      const partial = await completeOne(
        model,
        text,
        {
          "conclave.part": i + 1,
          "conclave.parts": parts.length,
          "conclave.phase": "map",
        },
        mapSignal,
      );
      if (!partial) {
        mapEmpty = true;
        mapAbort.abort();
      }
      return partial;
    } catch (err) {
      if (!hasMapError && !mapAbort.signal.aborted) {
        hasMapError = true;
        mapError = err;
        mapAbort.abort(err);
      }
      return undefined;
    }
  });
  if (hasMapError) throw mapError;
  if (mapEmpty || partials.some((p) => !p)) return undefined;

  const combined = partials
    .map(
      (p, i) => `<partial_checkpoint part="${i + 1}" of="${partials.length}">\n${p}\n</partial_checkpoint>`,
    )
    .join("\n\n");
  const reduceLimit = partSize(reduceModel.contextWindow);
  if (combined.length <= reduceLimit) {
    const mergePrompt = [
      combined,
      "Merge all chronological partial checkpoints above into ONE unified checkpoint without losing any figure, citation ID, artifact_id, memory_id, approval state, or next step.",
      `${INSTRUCTIONS}${focus}`,
    ].join("\n\n");
    return completeOne(reduceModel, mergePrompt, {
      "conclave.part": 1,
      "conclave.parts": 1,
      "conclave.phase": "reduce",
    });
  }
  return foldParts(
    completeOne,
    focus,
    reduceModel,
    splitTranscript(combined, reduceLimit),
    "partial_checkpoints",
  );
}
export async function runSummarizeWithModel(
  transcript: string,
  model: Model<Api>,
  reduceModel: Model<Api>,
  opts: SummarizeOpts,
): Promise<string | undefined> {
  const chunkLimit = partSize(model.contextWindow);
  const parts = splitTranscript(transcript, chunkLimit);
  const focus = opts.focus ? `\n\nAdditional compaction focus: ${opts.focus}` : "";

  const completeOne = async (
    targetModel: Model<Api>,
    text: string,
    attrs: Record<string, string | number>,
    callSignal: AbortSignal | undefined = opts.signal,
  ): Promise<string | undefined> => {
    const maxTokens = Math.min(
      MAX_SUMMARY_TOKENS,
      targetModel.maxTokens > 0 ? targetModel.maxTokens : MAX_SUMMARY_TOKENS,
    );
    const call = (telSpan?: import("@earendil-works/pi-telemetry").TelemetrySpan) =>
      opts.models.completeSimple(
        targetModel,
        {
          messages: [
            { role: "system", content: SYSTEM_PROMPT, timestamp: opts.now },
            { role: "user", content: [{ type: "text", text }], timestamp: opts.now },
          ],
        },
        {
          maxTokens,
          ...(callSignal ? { signal: callSignal } : {}),
          ...(telSpan ? { telemetry: telSpan } : {}),
        },
      );
    const message = opts.telemetry
      ? await opts.telemetry.startSpan(
          { name: "conclave.compaction.summarize", attributes: attrs },
          (telSpan) => call(telSpan),
        )
      : await call();
    await opts.onUsage?.(`${message.provider}/${message.model}`, message.usage);
    return answerOf(message);
  };

  return summarizeInParts({ model, reduceModel, opts, parts, focus, completeOne });
}
