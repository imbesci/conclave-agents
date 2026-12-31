import type { Message } from "@earendil-works/pi-ai";
import { text } from "../steps/summaries.ts";

export const WRAP_UP_NOTICE =
  "[Turn limit] You have one round of tool calls left before your final answer. Finish what is still open now, all in this one round: export the files you were asked for and run any last check.";
export const turnsLeftNotice = (left: number) => `[Turn limit] You have ${left} turns left.`;
export const FINAL_TURN_NOTICE =
  "[Turn limit] This is your last turn. Do NOT call any tool: a tool call now ends the run without an answer and your work is lost. Write your complete, concise final answer now, with every finding, its source ids, and the ids and names of the files you exported. Say what is unfinished.";
export function withNotice(messages: readonly Message[], notice: string, timestamp: number): Message[] {
  const at = messages.findLastIndex((m) => m.role !== "system");
  const last = messages[at];
  if (last?.role !== "toolResult" && last?.role !== "user") {
    return [...messages, { role: "user", content: text(notice), timestamp }];
  }
  const added = `\n\n${notice}`;
  const told: Message =
    last.role === "user" && typeof last.content === "string"
      ? { ...last, content: last.content + added }
      : ({ ...last, content: [...last.content, ...text(added)] } as Message);
  return messages.with(at, told);
}
