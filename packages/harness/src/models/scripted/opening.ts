import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { type AssistantMessage } from "@earendil-works/pi-ai";
import type { Msg } from "./messages.ts";

export function readOpeningTurn({
  tools,
  attachedMatch,
  prompt,
  results,
  reviseMatch,
}: {
  tools: Set<string>;
  attachedMatch: RegExpExecArray | null;
  prompt: string;
  results: Msg[];
  reviseMatch: RegExpExecArray | null;
}) {
  const skillMatch =
    /(?:^|\s)\/([a-z0-9][a-z0-9-]{1,47})\b|\b(?:use\s+skill|skill:)\s*([a-z0-9][a-z0-9-]{1,47})\b/i.exec(
      prompt,
    );
  const skillSlug = (skillMatch?.[1] ?? skillMatch?.[2])?.toLowerCase();
  const cleanGreetingPrompt = prompt
    .trim()
    .replace(/^@(?:lead|assistant|conclave)\b[\s,:]*/i, "")
    .trim();
  const isGreeting =
    !attachedMatch &&
    !skillSlug &&
    !reviseMatch &&
    /^(hi(?:\s+there)?|hello(?:\s+there)?|hey(?:\s+there)?|yo|sup|good\s+(?:morning|afternoon|evening)|how\s+are\s+you|thanks|thank\s+you|ok|okay|ping|test)[!?. ]*$/i.test(
      cleanGreetingPrompt,
    );

  const officeRe =
    /\b(docx|word\s+(?:doc|document|memo|report|deliverable)|xlsx|excel|financial model|pptx|deck|slides|ic memo|pdf)\b/i;
  const diagramRe =
    /\b(whiteboard|excalidraw|architecture\s+diagram|system\s+diagram|entity\s+diagram|draw\s+(?:a\s+)?diagram)\b/i;
  const visualRe = /\b(chart|waterfall|graph|plot|dashboard|visual|mermaid|diagram|html\s+brief)\b/i;

  if (results.length === 0 && !isGreeting && tools.has("tool_search")) {
    const queries: string[] = [];
    if (reviseMatch) {
      if (!tools.has("artifacts__read")) queries.push("artifacts read revise");
    } else {
      if (!tools.has("store1__search")) queries.push("store1 docs crm search");
      if (officeRe.test(prompt) && !tools.has("sandbox__render_deliverable"))
        queries.push("sandbox render deliverable office");
      if (diagramRe.test(prompt) && !tools.has("diagrams__create"))
        queries.push("diagrams create whiteboard");
      if (visualRe.test(prompt) && !tools.has("artifacts__create"))
        queries.push("artifacts create chart diagram");
      if (/\bemail\s+[a-z][a-z0-9_-]*/i.test(prompt) && !tools.has("actions__email_send"))
        queries.push("actions email send");
    }
    if (queries.length > 0) {
      return {
        outcome: fauxAssistantMessage(
          queries.map((query) => fauxToolCall("tool_search", { query, limit: 8 })),
          { stopReason: "toolUse" },
        ) satisfies AssistantMessage,
      };
    }
  }
  return { skillSlug, isGreeting, officeRe, diagramRe, visualRe };
}
