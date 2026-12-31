import { firstLine, clip } from "./text.ts";
import type { SearchOutcome } from "./types.ts";

export const NAMES_PER_DOMAIN = 30;
export const NAMES_IN_ALL = 200;
export function searchReply(
  query: string,
  { load, present, more, fits, unknown }: SearchOutcome,
  describe: (tool: string) => string,
  domains: readonly { name: string; description: string }[],
): string {
  const parts: string[] = [];
  const list = (names: readonly string[]) => names.map((n) => `- ${n}: ${firstLine(describe(n))}`).join("\n");
  if (unknown?.length) parts.push(`There is no tool named ${unknown.map((n) => clip(n, 80)).join(" or ")}.`);
  if (load.length) {
    parts.push(
      `Loaded ${load.length} tool${load.length === 1 ? "" : "s"}. You can call ${load.length === 1 ? "it" : "them"} from your next step:\n${list(load)}`,
    );
  }
  if (present.length)
    parts.push(
      `You have ${present.length === 1 ? "this one" : "these"} already, so just call ${present.length === 1 ? "it" : "them"}:\n${list(present)}`,
    );
  if (fits?.length)
    parts.push(
      `These may fit as well and are not loaded. If one fits better, search for its exact name to load it:\n${list(fits)}`,
    );
  if (more.length)
    parts.push(
      `${load.length || present.length ? "Other" : "Nothing fits well, so nothing was loaded. Weak"} matches (search for the exact names to load any you need): ${more.join(", ")}`,
    );
  if (load.length || present.length) return parts.join("\n\n");
  const rest = domains.map((d) => `- ${d.name}: ${clip(d.description, 160)}`).join("\n");
  return [
    ...(parts.length ? parts : [`No tool matches "${clip(query, 120)}".`]),
    rest
      ? `These domains have tools you can load. Search for a domain's name to load its tools, or say what you want to do in other words:\n${rest}`
      : "There are no other tools to load. Work with the ones you have, and say what is missing if they can't do it.",
  ].join("\n\n");
}
