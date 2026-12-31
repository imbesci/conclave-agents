import { AssistantEntry } from "@earendil-works/pi-durable";
import { answerText } from "../answer-text.ts";
import type { RunConversation, Settled } from "../state.ts";

export async function readAnswerText(
  { root, context }: RunConversation,
  settled: Settled | undefined,
): Promise<string> {
  if (settled?.status !== "done" || settled.type !== "input" || settled.answer === undefined) return "";
  const { answer } = settled;
  return answerText((await root.commit((tx) => tx.entry(AssistantEntry, answer), context))?.model?.[0]);
}
