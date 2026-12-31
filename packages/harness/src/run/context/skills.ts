import type { TaskSkillRecord } from "../../core/records/rooms.ts";
import { oneLine } from "./one-line.ts";

export function describeSkills(taskSkills: never[] | TaskSkillRecord[]) {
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
