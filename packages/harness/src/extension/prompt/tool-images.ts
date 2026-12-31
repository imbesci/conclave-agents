import type { Message } from "@earendil-works/pi-ai";

export const MAX_TOOL_IMAGES_PER_TURN = 12;

export function pruneToolImages(
  messages: readonly Message[],
  maxPerTurn = MAX_TOOL_IMAGES_PER_TURN,
): { messages: Message[]; changed: boolean } {
  const lastAssistantIdx = messages.findLastIndex((m) => m.role === "assistant");
  let changed = false;
  let keptThisTurn = 0;
  const out = messages.map((msg, idx) => {
    if (msg.role !== "toolResult" || !Array.isArray(msg.content)) return msg;
    const isEarlierTurn = idx <= lastAssistantIdx;
    let strippedEarlier = 0;
    let strippedCap = 0;
    const nextContent: typeof msg.content = [];
    for (const part of msg.content) {
      if (part && typeof part === "object" && part.type === "image") {
        if (isEarlierTurn) {
          strippedEarlier += 1;
          changed = true;
          continue;
        }
        if (keptThisTurn >= maxPerTurn) {
          strippedCap += 1;
          changed = true;
          continue;
        }
        keptThisTurn += 1;
      }
      nextContent.push(part);
    }
    if (!strippedEarlier && !strippedCap) return msg;
    const note = strippedEarlier
      ? `[${strippedEarlier} earlier slide preview image(s) omitted from prior turn to stay within model image limits; call sandbox__office_preview_slides again if you need to re-inspect them.]`
      : `[${strippedCap} additional slide preview image(s) omitted to stay within the ${maxPerTurn}-image per-turn limit; inspect remaining slides in a follow-up call.]`;
    return { ...msg, content: [...nextContent, { type: "text" as const, text: note }] } as Message;
  });
  return { messages: changed ? out : [...messages], changed };
}
