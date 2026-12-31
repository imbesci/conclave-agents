export const MAX_TITLE_CHARS = 80;
export const GENERIC_TITLES = new Set([
  "new session",
  "new chat",
  "untitled",
  "untitled session",
  "session",
  "chat",
]);
export const STRIP_INVISIBLE_RE =
  /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f\u0085\u061c\u115f\u1160\u200b\u200e\u200f\u2028-\u202e\u2060-\u2069\u2800\u3164\ufeff\uffa0]/g;
export const PREAMBLE_RE =
  /^(?:(?:sure|certainly|of course)[!,.]?\s+)?(?:here(?:'s|\s+is)\b.*|suggested\s+title\b.*|session\s+title\b.*)$/i;
export const REFUSAL_RE =
  /^(?:i\s+(?:can(?:not|'t)|am\s+unable|apologize|sorry)|sorry,?\s+i\b|as\s+an\s+ai\b)/i;
function stripTrailingTitlePunctuation(text: string): string {
  let out = text.replace(/[ :;,-]+$/, "");
  if (out.endsWith(".") && !/[A-Za-z]\.[A-Za-z]\.$/.test(out)) {
    out = out.replace(/\.+$/, "");
  }
  return out.replace(/[ :;,-]+$/, "");
}

export function cleanGeneratedTitle(raw: string): string | undefined {
  const withoutThink = raw.replace(/<think>[\s\S]*?<\/think>/gi, " ").replace(/<think>[\s\S]*$/gi, " ");
  const lines = withoutThink
    .split(/\r?\n/)
    .map((line) =>
      line
        .replace(STRIP_INVISIBLE_RE, " ")
        .replace(/[\u{E0000}-\u{E007F}]/gu, "")
        .trim(),
    )
    .filter((line) => line.length > 0);
  if (!lines.length) return undefined;

  let title = lines[0]!;
  if (lines.length > 1 && (title.endsWith(":") || PREAMBLE_RE.test(title))) {
    title = lines[1]!;
  }

  title = title.replace(/^(?:#+\s+|[-*•]\s+)/, "");
  title = title.replace(/^(?:(?:session\s+)?title|name)\s*:\s*/i, "").trim();

  for (let i = 0; i < 3; i++) {
    const prev = title;
    if (title.length >= 4 && title.startsWith("**") && title.endsWith("**")) {
      title = title.slice(2, -2).trim();
    } else if (title.length >= 4 && title.startsWith("__") && title.endsWith("__")) {
      title = title.slice(2, -2).trim();
    } else if (
      title.length >= 2 &&
      ((title[0] === title[title.length - 1] && (`"'` + "`*_").includes(title[0]!)) ||
        (title[0] === "\u201c" && title[title.length - 1] === "\u201d") ||
        (title[0] === "\u2018" && title[title.length - 1] === "\u2019"))
    ) {
      title = title.slice(1, -1).trim();
    }
    if (title === prev) break;
  }

  title = stripTrailingTitlePunctuation(title.replace(/\s+/g, " ").trim());
  if (title.length > MAX_TITLE_CHARS) {
    let cut = title.slice(0, MAX_TITLE_CHARS);
    const lastSpace = cut.lastIndexOf(" ");
    if (lastSpace >= 24) cut = cut.slice(0, lastSpace);
    title = stripTrailingTitlePunctuation(cut);
  }
  if (
    title.length < 2 ||
    !/[\p{L}\p{N}]/u.test(title) ||
    GENERIC_TITLES.has(title.toLowerCase()) ||
    PREAMBLE_RE.test(title) ||
    REFUSAL_RE.test(title)
  ) {
    return undefined;
  }
  return title;
}
