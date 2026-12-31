import { toolMatches } from "@conclave/agent-defs";
import type { WordsIf } from "./types.ts";

export function withWordsIf(
  base: string,
  words: readonly WordsIf[] | undefined,
  off: readonly string[],
): string {
  return [base, ...(words ?? []).filter((w) => !off.some((p) => toolMatches(p, w.tool))).map((w) => w.text)]
    .filter(Boolean)
    .join(" ");
}
