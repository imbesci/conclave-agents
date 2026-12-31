export type Msg = {
  role: string;
  content?: unknown;
  toolName?: string;
  toolsAdded?: { name: string }[];
  toolsRemoved?: { name: string }[];
};
export function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((c) => c?.type === "text")
    .map((c) => c.text as string)
    .join("\n");
}
export const STOP = new Set(
  "the a an and or of for to in on with about what which who how is are was were be me my our we us please find show give tell all any this that from by can you summarise summarize summary email send".split(
    " ",
  ),
);
