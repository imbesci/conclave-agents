import type { McpResult } from "./types.ts";

const SHARED_OAUTH_LIST_KEYS = new Set([
  "items",
  "results",
  "records",
  "data",
  "notes",
  "events",
  "messages",
  "files",
  "values",
  "entries",
]);
const SHARED_OAUTH_ID_KEYS = ["id", "_id", "uri", "key", "record_id", "item_id"];

export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(obj[k])}`).join(",")}}`;
}
function itemKey(item: unknown): string | null {
  if (item === null || typeof item !== "object" || Array.isArray(item)) return null;
  const rec = item as Record<string, unknown>;
  for (const k of SHARED_OAUTH_ID_KEYS) {
    const v = rec[k];
    if (typeof v === "string" || typeof v === "number") return `${k}:${String(v)}`;
  }
  return null;
}
function intersectArray(arrays: unknown[][]): unknown[] | null {
  if (arrays.length === 0) return [];
  const first = arrays[0]!;
  const firstKeys = first.map(itemKey);
  if (first.length === 0 || firstKeys.every((k) => k !== null)) {
    const memberMaps = arrays.slice(1).map((arr) => {
      const m = new Map<string, string>();
      for (const el of arr) {
        const k = itemKey(el);
        if (k === null) return null;
        m.set(k, canonicalJson(el));
      }
      return m;
    });
    if (memberMaps.some((m) => m === null)) return null;
    const kept: unknown[] = [];
    const seen = new Set<string>();
    for (let i = 0; i < first.length; i++) {
      const k = firstKeys[i]!;
      if (seen.has(k)) continue;
      const canon = canonicalJson(first[i]);
      if (memberMaps.every((m) => m!.get(k) === canon)) {
        seen.add(k);
        kept.push(first[i]);
      }
    }
    return kept;
  }
  if (arrays.every((arr) => arr.every((el) => el === null || typeof el !== "object"))) {
    const otherSets = arrays.slice(1).map((arr) => new Set(arr.map(canonicalJson)));
    const seen = new Set<string>();
    const kept: unknown[] = [];
    for (const el of first) {
      const c = canonicalJson(el);
      if (!seen.has(c) && otherSets.every((s) => s.has(c))) {
        seen.add(c);
        kept.push(el);
      }
    }
    return kept;
  }
  return null;
}
const SHARED_OAUTH_STRIP_META_KEYS = new Set([
  "count",
  "total",
  "total_count",
  "totalCount",
  "size",
  "length",
  "num_results",
  "numResults",
  "next_cursor",
  "nextCursor",
  "cursor",
  "page_token",
  "next_page_token",
  "pageToken",
  "nextPageToken",
  "has_more",
  "hasMore",
  "offset",
]);

export function intersectSharedOAuthResults(results: McpResult[]): McpResult {
  if (results.length === 0) {
    return {
      text: "Not everyone in this room could access that external resource.",
      isError: true,
      conclave: undefined,
    };
  }
  if (results.length === 1) return results[0]!;
  if (results.some((r) => r.isError)) {
    return {
      text: "Not everyone in this room could access that external resource.",
      isError: true,
      conclave: undefined,
    };
  }
  const texts = results.map((r) => r.text);
  if (texts.every((t) => t === texts[0])) {
    return { ...results[0]!, conclave: undefined };
  }
  let parsed: unknown[];
  try {
    parsed = texts.map((t) => JSON.parse(t));
  } catch {
    return {
      text: "This external resource returned different results for members of this room and cannot be shown in a shared room.",
      isError: true,
      conclave: undefined,
    };
  }
  if (parsed.every((v) => Array.isArray(v))) {
    const intersected = intersectArray(parsed as unknown[][]);
    if (intersected !== null) {
      return { text: JSON.stringify(intersected), isError: false, conclave: undefined };
    }
  } else if (parsed.every((v) => v !== null && typeof v === "object" && !Array.isArray(v))) {
    const objs = parsed as Record<string, unknown>[];
    const first = objs[0]!;
    const listKeys = Object.keys(first).filter(
      (k) => SHARED_OAUTH_LIST_KEYS.has(k) && Array.isArray(first[k]),
    );
    if (listKeys.length === 1) {
      const lk = listKeys[0]!;
      if (objs.every((o) => Array.isArray(o[lk]))) {
        const intersected = intersectArray(objs.map((o) => o[lk] as unknown[]));
        const metaMatches = objs.slice(1).every((o) => {
          const k1 = Object.keys(first)
            .filter((k) => k !== lk && !SHARED_OAUTH_STRIP_META_KEYS.has(k))
            .sort();
          const k2 = Object.keys(o)
            .filter((k) => k !== lk && !SHARED_OAUTH_STRIP_META_KEYS.has(k))
            .sort();
          if (k1.length !== k2.length || k1.some((k, i) => k !== k2[i])) return false;
          return k1.every((k) => canonicalJson(first[k]) === canonicalJson(o[k]));
        });
        if (intersected !== null && metaMatches) {
          const out: Record<string, unknown> = {};
          for (const [k, v] of Object.entries(first)) {
            if (k === lk || SHARED_OAUTH_STRIP_META_KEYS.has(k)) continue;
            out[k] = v;
          }
          out[lk] = intersected;
          out._shared_room_intersection = true;
          out._shared_room_notice =
            "Filtered to items identically visible to all room members; pagination cursors and totals were omitted.";
          return { text: JSON.stringify(out), isError: false, conclave: undefined };
        }
      }
    }
  }
  return {
    text: "This external resource returned different results for members of this room and cannot be shown in a shared room.",
    isError: true,
    conclave: undefined,
  };
}
