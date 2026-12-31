export function assistantText(message: unknown): string {
  const content = (message as { content?: unknown })?.content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((c) => c?.type === "text")
    .map((c) => c.text)
    .join("\n")
    .trim();
}
export type DelegateCheckpoint =
  | { phase: "queued"; slotKey: string; attempt: number }
  | {
      childTaskId: string;
      conversationId: string;
      startedAt?: string;
      notes?: string[];
    };
export type DelegateChild = { taskId: string; scope: string[] };
export const SUBAGENT = "subagent";
export const MAX_EAGER_CHILD_TOOLS = 15;
export type DelegateArgs = {
  title: string;
  task: string;
  seed_paths?: string[] | undefined;
  allowed_tools?: string[] | undefined;
  deliverables?: string[] | undefined;
  effort?: "low" | "medium" | "high" | undefined;
  size?: "medium" | "small" | "large" | undefined;
  preload_tools?: string[] | undefined;
  model?: string | undefined;
  continue?: string | undefined;
};
export type DelegateProgress = { childTaskId: string | undefined; startedAt: string | undefined };
