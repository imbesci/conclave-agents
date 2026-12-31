import { type SummarizeOpts, runSummarizeWithModel } from "./summarizing.ts";
import { transcriptOf } from "./transcript.ts";

function applyStandingCorrections(
  checkpoint: string | undefined,
  standingCorrections?: readonly string[],
): string | undefined {
  if (!checkpoint) return checkpoint;
  const activeCorrections = (standingCorrections ?? []).map((c) => c.trim()).filter(Boolean);
  const stripped = checkpoint
    .replace(/(?:^|\n)##\s+Standing User Corrections\s*&\s*Constraints[\s\S]*?(?=\n##\s+|$)/i, "")
    .trim();
  if (activeCorrections.length) {
    return `## Standing User Corrections & Constraints\n${activeCorrections.map((c) => `- ${c}`).join("\n")}\n\n${stripped}`;
  }
  return stripped;
}

export async function summarizeHistory(
  messages: readonly unknown[],
  opts: SummarizeOpts,
): Promise<string | undefined> {
  const transcript = transcriptOf(messages);
  const reduceModel = opts.reduceModel ?? opts.fallbackModel ?? opts.model;
  try {
    const primary = await runSummarizeWithModel(transcript, opts.model, reduceModel, opts);
    if (primary) return applyStandingCorrections(primary, opts.standingCorrections);
  } catch (err) {
    if (opts.signal?.aborted || !opts.fallbackModel || opts.fallbackModel.id === opts.model.id) {
      throw err;
    }
  }
  if (opts.fallbackModel && opts.fallbackModel.id !== opts.model.id && !opts.signal?.aborted) {
    const fallback = await runSummarizeWithModel(transcript, opts.fallbackModel, opts.fallbackModel, opts);
    return applyStandingCorrections(fallback, opts.standingCorrections);
  }
  return undefined;
}
