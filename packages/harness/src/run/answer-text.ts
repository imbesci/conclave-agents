export function answerText(message: unknown): string {
  const content = (message as { content?: unknown })?.content;
  if (!Array.isArray(content)) return typeof content === "string" ? content : "";
  return content
    .filter((c) => c?.type === "text")
    .map((c) => c.text)
    .join("\n")
    .trim();
}
export function jsonFromText(answer: string): unknown {
  const body = /```(?:json)?\s*([\s\S]*?)```/.exec(answer)?.[1] ?? answer;
  try {
    const parsed: unknown = JSON.parse(body.trim());
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}
