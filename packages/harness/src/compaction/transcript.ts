const MIN_PART_CHARS = 20000;
const MAX_PART_CHARS = 400000;

export function transcriptOf(messages: readonly unknown[]): string {
  const parts: string[] = [];
  for (const m of messages) {
    const rec = m as { role?: string; content?: unknown; toolName?: string };
    let body = "";
    if (typeof rec.content === "string") {
      body = rec.content;
    } else if (Array.isArray(rec.content)) {
      body = rec.content
        .map((b: any) => {
          if (b?.type === "text" && typeof b.text === "string") return b.text;
          if (b?.type === "toolCall") return `[toolCall ${b.name}(${JSON.stringify(b.arguments ?? {})})]`;
          return "";
        })
        .filter(Boolean)
        .join("\n");
    }
    if (body) parts.push(`[${rec.role ?? "unknown"}${rec.toolName ? `:${rec.toolName}` : ""}]\n${body}`);
  }
  return parts.join("\n\n");
}

export function partSize(contextWindow: number): number {
  return Math.min(MAX_PART_CHARS, Math.max(MIN_PART_CHARS, Math.floor(contextWindow || 0)));
}

export function splitTranscript(transcript: string, size: number): string[] {
  const parts: string[] = [];
  let at = 0;
  while (at < transcript.length) {
    let end = Math.min(at + size, transcript.length);
    if (end < transcript.length) {
      const floor = at + Math.floor(size * 0.7);
      for (const mark of ["\n\n", "\n", " "]) {
        const cut = transcript.lastIndexOf(mark, end - mark.length);
        if (cut >= floor) {
          end = cut + mark.length;
          break;
        }
      }
    }
    parts.push(transcript.slice(at, end));
    at = end;
  }
  return parts;
}
