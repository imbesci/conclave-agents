export const oneLine = (raw: string | undefined, maxLen: number): string =>
  (raw ?? "")
    .replace(/[\x00-\x1f\x7f\u0085\u200b-\u200f\u2028-\u202e\u2060-\u2069\ufeff]+/g, " ")
    .replace(/[\u{E0000}-\u{E007F}]/gu, "")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, maxLen);
