import { oneLine } from "./one-line.ts";

export function describeSkills(
  taskSkills:
    | never[]
    | {
        skill_id: string;
        slug: string;
        scope: string;
        kind: string;
        name: string;
        description: string;
        preferred_role: string;
        tags: string[];
      }[],
) {
  const skillsSummary = taskSkills.length
    ? [
        "<available_skills>",
        "Available Conclave skills (call skills__load with slug to load full checklist):",
        ...taskSkills.slice(0, 30).map((s) => {
          const nm = oneLine(s.name, 90);
          const desc = oneLine(s.description, 100);
          return `- /${oneLine(s.slug, 48)} (${nm}${desc ? `: ${desc}` : ""})`;
        }),
        "</available_skills>",
      ].join("\n")
    : undefined;
  return skillsSummary;
}
