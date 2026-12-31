import { WEBHOOK_PATH_RE } from "./patterns.ts";
import {
  UUID_SEG_RE,
  PREFIXED_ID_SEG_RE,
  NUMERIC_SEG_RE,
  OPAQUE_ID_SEG_RE,
  COLLECTION_SEGMENTS,
  STATIC_SUBACTIONS,
} from "./url-segments.ts";

export function normalizePath(path: string): string {
  if (!path) return "/";
  const clean = path.split("?")[0]!.split("#")[0]!;
  if (WEBHOOK_PATH_RE.test(clean)) {
    WEBHOOK_PATH_RE.lastIndex = 0;
    return clean.replace(WEBHOOK_PATH_RE, "$1/[REDACTED]");
  }
  const parts = clean.split("/");
  let prev = "";
  const out = parts.map((seg) => {
    if (!seg) return seg;
    const isId =
      UUID_SEG_RE.test(seg) ||
      PREFIXED_ID_SEG_RE.test(seg) ||
      NUMERIC_SEG_RE.test(seg) ||
      OPAQUE_ID_SEG_RE.test(seg) ||
      seg.startsWith("p:") ||
      (COLLECTION_SEGMENTS.has(prev) && !STATIC_SUBACTIONS.has(seg.toLowerCase()) && !seg.startsWith(":"));
    prev = isId ? ":id" : seg.toLowerCase();
    return isId ? ":id" : seg;
  });
  return out.join("/") || "/";
}

export function sanitizeUrl(rawUrl: string): string {
  if (!rawUrl) return "";
  try {
    const parsed = new URL(rawUrl);
    const hostPort = parsed.port ? `${parsed.hostname}:${parsed.port}` : parsed.hostname;
    return `${parsed.protocol}//${hostPort}${normalizePath(parsed.pathname)}`;
  } catch {
    return "[INVALID_URL]";
  }
}
