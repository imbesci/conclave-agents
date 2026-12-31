export const WRITING_EVERY_MS = 200;
const WRITING_PREVIEW_MAX_CHARS = 420;
const WRITING_PREVIEW_LINES = 6;
const WRITING_PREVIEW_TOOLS = new Set([
  "sandbox.python",
  "sandbox.exec",
  "sandbox.write_file",
  "artifacts.create",
  "artifacts.revise",
  "diagrams.create",
  "diagrams.update",
  "pages.publish",
]);

export type WritingProgress = {
  tool: string;
  lines: number;
  chars: number;
  preview?: string;
};
function stripLoneSurrogates(s: string): string {
  let out = "";
  for (let i = 0; i < s.length; i++) {
    const code = s.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < s.length ? s.charCodeAt(i + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        out += s[i]! + s[i + 1]!;
        i += 1;
      }
      continue;
    }
    if (code >= 0xdc00 && code <= 0xdfff) continue;
    out += s[i]!;
  }
  return out;
}
function sliceTailUtf16Safe(s: string, maxChars: number): string {
  const sliced = s.length <= maxChars ? s : s.slice(s.length - maxChars);
  return stripLoneSurrogates(sliced);
}
function longestStringIn(val: unknown): string {
  let longest = "";
  let visited = 0;
  const walk = (node: unknown, depth: number) => {
    if (depth > 6 || visited >= 200 || node == null) return;
    if (typeof node === "string") {
      if (node.length > longest.length) longest = node;
      return;
    }
    if (typeof node !== "object") return;
    visited += 1;
    if (Array.isArray(node)) {
      for (const item of node) {
        if (visited >= 200) break;
        walk(item, depth + 1);
      }
      return;
    }
    for (const v of Object.values(node as Record<string, unknown>)) {
      if (visited >= 200) break;
      walk(v, depth + 1);
    }
  };
  walk(val, 0);
  return longest;
}

export function writingOf(name: string, args: unknown): WritingProgress {
  const longest = longestStringIn(args);
  const tool = name.replace("__", ".").slice(0, 120);
  const chars = longest.length;
  let lines = 0;
  if (chars > 0) {
    lines = 1;
    for (let i = 0; i < chars; i++) {
      if (longest.charCodeAt(i) === 10) lines += 1;
    }
  }
  let preview: string | undefined;
  if (chars > 0 && WRITING_PREVIEW_TOOLS.has(tool)) {
    const windowTail = sliceTailUtf16Safe(longest, 4096);
    const tailLines = windowTail
      .replace(/\r\n/g, "\n")
      .split("\n")
      .filter((ln, idx, arr) => ln.trim().length > 0 || idx === arr.length - 1)
      .slice(-WRITING_PREVIEW_LINES)
      .join("\n")
      .trimEnd();
    if (tailLines) {
      preview =
        tailLines.length > WRITING_PREVIEW_MAX_CHARS
          ? `…${sliceTailUtf16Safe(tailLines, WRITING_PREVIEW_MAX_CHARS)}`
          : tailLines;
    }
  }
  return preview !== undefined ? { tool, lines, chars, preview } : { tool, lines, chars };
}
