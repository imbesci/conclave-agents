import {
  DSN_PASSWORD_RE,
  WEBHOOK_PATH_RE,
  URL_QUERY_IN_TEXT_RE,
  PG_DETAIL_LINE_RE,
  PG_KEY_DETAIL_RE,
  PG_FAILING_ROW_RE,
  PYDANTIC_INPUT_RE,
  QUERY_SECRET_RE,
  SECRET_VALUE_RE,
  SENSITIVE_KEY_RE,
} from "./patterns.ts";
import { SAFE_DOMAIN_KEYS, SAFE_METRIC_KEYS, SAFE_METRIC_SUFFIXES } from "./safe-keys.ts";

function isSafeKey(keyHint: string): boolean {
  const lk = keyHint.toLowerCase();
  if (SAFE_DOMAIN_KEYS.has(lk) || SAFE_METRIC_KEYS.has(lk)) return true;
  const tail = lk.includes(".") ? lk.slice(lk.lastIndexOf(".") + 1) : lk;
  if (SAFE_DOMAIN_KEYS.has(tail) || SAFE_METRIC_KEYS.has(tail)) return true;
  return SAFE_METRIC_SUFFIXES.some((s) => tail.endsWith(s));
}

export function scrubText(text: string): string {
  return text
    .replace(DSN_PASSWORD_RE, "$1[REDACTED]$2")
    .replace(WEBHOOK_PATH_RE, "$1/[REDACTED]")
    .replace(URL_QUERY_IN_TEXT_RE, "$1?[REDACTED]")
    .replace(PG_DETAIL_LINE_RE, "$1[REDACTED]")
    .replace(PG_KEY_DETAIL_RE, "$1([REDACTED])=([REDACTED])")
    .replace(PG_FAILING_ROW_RE, "$1([REDACTED])")
    .replace(PYDANTIC_INPUT_RE, "$1[REDACTED]")
    .replace(QUERY_SECRET_RE, "$1[REDACTED]")
    .replace(SECRET_VALUE_RE, "[REDACTED]");
}

export function scrubValue(value: unknown, keyHint = ""): unknown {
  if (keyHint && !isSafeKey(keyHint) && SENSITIVE_KEY_RE.test(keyHint)) {
    return "[REDACTED]";
  }
  if (value === null || value === undefined || typeof value === "boolean" || typeof value === "number") {
    return value;
  }
  if (typeof value === "string") return scrubText(value);
  if (Array.isArray(value)) return value.map((v) => scrubValue(v));
  if (typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = scrubValue(v, k);
    }
    return out;
  }
  return scrubText(String(value));
}
