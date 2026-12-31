import { SEED_TOOL } from "../tool-rules/names.ts";

export function shortTitle(raw: string | undefined): string {
  const line = Buffer.from(raw ?? "", "utf8")
    .toString("utf8")
    .replace(/[\u0000-\u001f\u007f\s]+/g, " ")
    .trim();
  return [...line].slice(0, 80).join("").trim() || "Subtask";
}
export function toolPattern(named: string, fullNames: ReadonlyMap<string, string>): string {
  const isServer = [...fullNames.values()].some((full) => full.startsWith(`${named}.`));
  return (
    fullNames.get(named) ?? (isServer ? `${named}.*` : named.includes(".") ? named : named.replace("__", "."))
  );
}
export function subagentPrompt(
  task: string,
  seedPaths: readonly string[],
  canSeed: boolean,
  deliverables: readonly string[],
): string {
  const parts: string[] = [];
  if (seedPaths.length) {
    parts.push(
      "<lead_workspace_files>",
      canSeed
        ? `Your lead saved these files for you in its own Python sandbox. Before anything else, call \`${SEED_TOOL}\` with exactly these paths to copy them into yours:`
        : "Your lead pointed to these files in its own Python sandbox, but you have no tool to open them. Say so in your answer if you needed them:",
      JSON.stringify(seedPaths),
      "</lead_workspace_files>",
      "",
    );
  }
  if (deliverables.length) {
    parts.push(
      "<deliverables>",
      "Export a file under each of these exact names. Export a complete first version early, then improve it and export it again:",
      JSON.stringify(deliverables),
      "</deliverables>",
      "",
    );
  }
  return [...parts, task].join("\n");
}
export const CUT_OFF =
  "The subagent ran out of turns before it could answer. The files it exported are in the status below and may be unfinished. To have it finish, call `delegate` again with `continue` set to its id.";
