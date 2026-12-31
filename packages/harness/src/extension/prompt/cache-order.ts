import type { Message } from "@earendil-works/pi-ai";

const ROOM_CONTEXT_SECTION_MARKER = "\n\n<conclave-room-context>";

export function reorderSystemSectionsForCache(messages: readonly Message[]): {
  messages: Message[];
  changed: boolean;
} {
  let changed = false;
  const out = messages.map((msg) => {
    if (msg.role !== "system") return msg;
    const sections = (msg as { sections?: Record<string, string | null> }).sections;
    if (!sections || !("conclave-room-context" in sections) || !("instructions" in sections)) {
      return msg;
    }
    const keys = Object.keys(sections);
    const roomIdx = keys.indexOf("conclave-room-context");
    const instrIdx = keys.indexOf("instructions");
    if (roomIdx < 0 || instrIdx < 0 || instrIdx < roomIdx) return msg;
    const reordered: Record<string, string | null> = {};
    for (const k of keys) {
      if (k === "conclave-room-context") continue;
      reordered[k] = sections[k]!;
    }
    reordered["conclave-room-context"] = sections["conclave-room-context"]!;
    changed = true;
    return { ...msg, sections: reordered } as Message;
  });
  return { messages: changed ? out : [...messages], changed };
}

export function splitSystemPromptCacheBlocks(payload: unknown): unknown | undefined {
  if (!payload || typeof payload !== "object") return undefined;
  const rec = payload as Record<string, unknown>;
  const sys = rec.system;
  if (!Array.isArray(sys)) return undefined;

  if (sys.length === 2) {
    const first = sys[0] as { text?: unknown } | undefined;
    const second = sys[1] as { cachePoint?: unknown } | undefined;
    if (typeof first?.text === "string" && second && "cachePoint" in second && second.cachePoint) {
      const splitAt = first.text.indexOf(ROOM_CONTEXT_SECTION_MARKER);
      if (splitAt > 0) {
        const staticPart = first.text.slice(0, splitAt);
        const volatilePart = first.text.slice(splitAt + 2);
        if (staticPart.trim() && volatilePart.trim()) {
          return {
            ...rec,
            system: [{ text: staticPart }, second, { text: volatilePart }, second],
          };
        }
      }
    }
  }

  if (sys.length === 1) {
    const block = sys[0] as { type?: unknown; text?: unknown; cache_control?: unknown } | undefined;
    if (block?.type === "text" && typeof block.text === "string" && block.cache_control) {
      const splitAt = block.text.indexOf(ROOM_CONTEXT_SECTION_MARKER);
      if (splitAt > 0) {
        const staticPart = block.text.slice(0, splitAt);
        const volatilePart = block.text.slice(splitAt + 2);
        if (staticPart.trim() && volatilePart.trim()) {
          return {
            ...rec,
            system: [
              { ...block, text: staticPart },
              { ...block, text: volatilePart },
            ],
          };
        }
      }
    }
  }

  return undefined;
}
