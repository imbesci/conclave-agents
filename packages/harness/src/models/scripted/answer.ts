import { fauxAssistantMessage, fauxToolCall, fauxText } from "@earendil-works/pi-ai/providers/faux";
import { summarise } from "./demo-content.ts";
import { DEMO_NOTICE } from "./demo.ts";
import { type Msg, textOf } from "./messages.ts";

export function writeFinalAnswer({
  tools,
  prompt,
  results,
  nonSearchResults,
  used,
  reviseMatch,
}: {
  tools: Set<string>;
  prompt: string;
  results: Msg[];
  nonSearchResults: Msg[];
  used: Set<string | undefined>;
  reviseMatch: RegExpExecArray | null;
}) {
  if (
    reviseMatch &&
    used.has("artifacts__read") &&
    !used.has("artifacts__revise") &&
    tools.has("artifacts__revise")
  ) {
    const readRes = results.find((r) => r.toolName === "artifacts__read");
    if (readRes) {
      try {
        const parsed = JSON.parse(textOf(readRes.content)) as {
          artifact_id?: string;
          render_mode?: string;
          inline_content?: string | null;
        };
        const raw = parsed.inline_content ?? "";
        if (parsed.artifact_id && raw) {
          let edit: { find: string; replace: string } | null = null;
          const targetNum = /\bto\s+(\d+(?:\.\d+)?)/i.exec(prompt)?.[1];
          const numMatch = targetNum ? raw.match(/\d+\.\d+/g) : null;
          if (targetNum && numMatch?.length) {
            edit = { find: numMatch[numMatch.length - 1]!, replace: targetNum };
          } else if (parsed.render_mode === "chart") {
            const title = /"title"\s*:\s*"(?:[^"\\]|\\.)*/.exec(raw)?.[0];
            if (title) edit = { find: title, replace: `${title} (demo revision)` };
          } else {
            const firstLine = raw.split("\n").find((l) => l.trim().length > 0);
            if (firstLine) edit = { find: firstLine, replace: `${firstLine} (Revised)` };
          }
          if (edit) {
            return fauxAssistantMessage(
              [
                fauxToolCall("artifacts__revise", {
                  artifact_id: parsed.artifact_id,
                  summary: "Revised by the offline demo",
                  edits: [edit],
                }),
              ],
              { stopReason: "toolUse" },
            );
          }
        }
      } catch {}
    }
  }

  const email = /\bemail\s+([a-z][a-z0-9_-]*)/i.exec(prompt);
  if (email && tools.has("actions__email_send") && !used.has("actions__email_send")) {
    return fauxAssistantMessage(
      [
        fauxToolCall("actions__email_send", {
          to: [email[1]!.toLowerCase()],
          subject: "Conclave summary",
          body: summarise(nonSearchResults),
        }),
      ],
      { stopReason: "toolUse" },
    );
  }
  return fauxAssistantMessage([fauxText(`${DEMO_NOTICE}\n\n${summarise(nonSearchResults)}`)]);
}
