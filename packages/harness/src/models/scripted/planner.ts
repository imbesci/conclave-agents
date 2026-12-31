import {
  type FauxResponseFactory,
  fauxAssistantMessage,
  fauxToolCall,
  fauxText,
} from "@earendil-works/pi-ai/providers/faux";
import { writeFinalAnswer } from "./answer.ts";
import { keywords, sampleFor } from "./demo.ts";
import { type Msg, textOf } from "./messages.ts";
import { readOpeningTurn } from "./opening.ts";
import { planToolCalls } from "./tool-calls.ts";

export const planner: FauxResponseFactory = (context) => {
  const messages = context.messages as unknown as Msg[];
  const tools = new Set<string>();
  let resultSchema: unknown;
  for (const m of messages) {
    if (m.role !== "system") continue;
    for (const t of m.toolsAdded ?? []) {
      tools.add(t.name);
      if (t.name === "submit_result") resultSchema = (t as { parameters?: unknown }).parameters;
    }
    for (const t of m.toolsRemoved ?? []) tools.delete(t.name);
  }
  let lastUser = -1;
  messages.forEach((m, i) => {
    if (m.role === "user") lastUser = i;
  });
  const rawPrompt = lastUser >= 0 ? textOf(messages[lastUser]!.content) : "";
  const attachedMatch = /\n\n\[Attached room files:[\s\S]*$/.exec(rawPrompt);
  const prompt = attachedMatch ? rawPrompt.slice(0, attachedMatch.index).trim() : rawPrompt;
  const attachedArtId = /artifact_id=(art_[a-z0-9_-]+)/i.exec(attachedMatch?.[0] ?? "")?.[1];
  const results = messages.slice(lastUser + 1).filter((m) => m.role === "toolResult");
  const nonSearchResults = results.filter((r) => r.toolName !== "tool_search");
  const used = new Set(results.map((r) => r.toolName));
  const words = keywords(prompt);

  if (resultSchema) {
    const file = /art_[a-z0-9_-]+/i.exec(prompt)?.[0];
    if (results.length === 0 && file && tools.has("room_files__read")) {
      return fauxAssistantMessage([fauxToolCall("room_files__read", { artifact_id: file })], {
        stopReason: "toolUse",
      });
    }
    return fauxAssistantMessage([fauxToolCall("submit_result", sampleFor(resultSchema))], {
      stopReason: "toolUse",
    });
  }

  const reviseMatch = /\b(?:revise|update|fix|edit)\s+(?:artifact\s+)?(art_[a-z0-9_-]+)\b/i.exec(prompt);
  const openingTurn = readOpeningTurn({ tools, attachedMatch, prompt, results, reviseMatch });
  if (openingTurn.outcome) return openingTurn.outcome;
  const { skillSlug, isGreeting, officeRe, diagramRe, visualRe } = openingTurn;

  if (nonSearchResults.length === 0) {
    const calls = [];
    if (skillSlug && tools.has("skills__load")) calls.push(fauxToolCall("skills__load", { slug: skillSlug }));
    if (isGreeting) {
      return fauxAssistantMessage([
        fauxText(
          "Hi! I'm Conclave's offline demo assistant. Ask me about firm exposures, research docs, uploaded files, or charts — or activate OpenRouter / Amazon Bedrock in Admin → Platform for live LLM conversations.",
        ),
      ]);
    }
    if (reviseMatch && tools.has("artifacts__read")) {
      calls.push(fauxToolCall("artifacts__read", { artifact_id: reviseMatch[1]! }));
      return fauxAssistantMessage(calls, { stopReason: "toolUse" });
    }
    if (tools.has("store1__search"))
      calls.push(fauxToolCall("store1__search", { query: words.join(" or "), limit: 8 }));
    planToolCalls({
      tools,
      attachedMatch,
      prompt,
      attachedArtId,
      words,
      officeRe,
      diagramRe,
      visualRe,
      calls,
    });
    if (calls.length) return fauxAssistantMessage(calls, { stopReason: "toolUse" });
  }

  return writeFinalAnswer({ tools, prompt, results, nonSearchResults, used, reviseMatch });
};
