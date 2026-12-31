import type { ExtractedMemoryItem } from "../../core/records/memory.ts";
import { normalizeForMatch, isMemoryRemovalCommand, enclosingClausesForQuote } from "./removal-commands.ts";
import type { MemoryExtractSteer } from "./types.ts";

export const VALID_SCOPES = new Set(["session", "personal"]);
export const VALID_KINDS = new Set([
  "correction",
  "preference",
  "procedure",
  "decision",
  "fact",
  "reference",
]);
function readMemoryItems(
  defaults:
    | {
        sourceMessageId?: string;
        sourceSteerId?: string;
        userText?: string;
        steers?: readonly MemoryExtractSteer[];
      }
    | undefined,
  rawItems: unknown[],
  normMain: string,
): ExtractedMemoryItem[] {
  const normSteers = (defaults?.steers ?? []).map((s) => ({
    ...s,
    norm: normalizeForMatch(s.text),
  }));
  const out: ExtractedMemoryItem[] = [];
  for (const entry of rawItems.slice(0, 4)) {
    if (!entry || typeof entry !== "object") continue;
    const r = entry as Record<string, unknown>;
    const scope = String(r.scope ?? "")
      .trim()
      .toLowerCase();
    const kind = String(r.kind ?? "")
      .trim()
      .toLowerCase();
    const body = String(r.body ?? "")
      .trim()
      .slice(0, 4000);
    const quote = String(r.quote ?? "")
      .trim()
      .slice(0, 1000);
    if (!VALID_SCOPES.has(scope) || !VALID_KINDS.has(kind) || !body) continue;
    if ((scope === "session" || r.explicit_permanent === true) && quote.length < 8) continue;
    if (isMemoryRemovalCommand(quote) || isMemoryRemovalCommand(body)) continue;

    let matchedMsgId = defaults?.sourceMessageId;
    let matchedSteerId = defaults?.sourceSteerId;
    const nq = normalizeForMatch(quote);
    let sourceTextForClause = defaults?.userText ?? "";
    if (nq && normSteers.length) {
      const steerHit = normSteers.find((s) => s.norm && s.norm.includes(nq));
      if (steerHit) {
        matchedMsgId = steerHit.messageId;
        matchedSteerId = steerHit.steerId;
        sourceTextForClause = steerHit.text;
      } else if (normMain && !normMain.includes(nq)) {
        matchedMsgId = undefined;
        sourceTextForClause = "";
      }
    }
    if (
      quote &&
      sourceTextForClause &&
      enclosingClausesForQuote(sourceTextForClause, quote).some(isMemoryRemovalCommand)
    ) {
      continue;
    }

    const title = String(r.title ?? "")
      .trim()
      .slice(0, 160);
    const subject_key = String(r.subject_key ?? "")
      .trim()
      .slice(0, 96);
    const keywords = Array.isArray(r.keywords)
      ? r.keywords
          .map((k) => String(k ?? "").trim())
          .filter(Boolean)
          .slice(0, 12)
      : [];

    out.push({
      scope: scope as "session" | "personal",
      kind: kind as ExtractedMemoryItem["kind"],
      title,
      body,
      subject_key,
      keywords,
      quote,
      explicit_permanent: Boolean(r.explicit_permanent),
      ...(matchedMsgId ? { source_message_id: matchedMsgId } : {}),
      ...(matchedSteerId ? { source_steer_id: matchedSteerId } : {}),
    });
  }
  return out;
}

export function parseExtractedMemories(
  raw: string,
  defaults?: {
    sourceMessageId?: string;
    sourceSteerId?: string;
    userText?: string;
    steers?: readonly MemoryExtractSteer[];
  },
): ExtractedMemoryItem[] {
  const stripped = raw
    .replace(/<think>[\s\S]*?<\/think>/gi, " ")
    .replace(/<think>[\s\S]*$/gi, " ")
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```$/i, "")
    .trim();
  const start = stripped.indexOf("{");
  const end = stripped.lastIndexOf("}");
  if (start < 0 || end <= start) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(stripped.slice(start, end + 1));
  } catch {
    return [];
  }
  const rawItems = Array.isArray((parsed as { items?: unknown })?.items)
    ? (parsed as { items: unknown[] }).items
    : [];
  const normMain = defaults?.userText ? normalizeForMatch(defaults.userText) : "";
  return readMemoryItems(defaults, rawItems, normMain);
}
