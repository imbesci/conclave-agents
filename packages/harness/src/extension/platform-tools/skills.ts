import type { JsonValue } from "@earendil-works/chord/json";
import type { ToolRegistration } from "@earendil-works/pi-durable";
import { obj, str } from "@earendil-works/pi-schema";
import { featureTool } from "./feature-tools.ts";
import type { Deps } from "../dependencies.ts";

export function skillTools(deps: Deps): ToolRegistration[] {
  const clean = (raw: unknown) =>
    String(raw ?? "")
      .trim()
      .toLowerCase()
      .replace(/^\/+/, "");
  return [
    featureTool(
      {
        name: "skills.load",
        description:
          "Load the full procedural instructions and checklist for an available Conclave skill by slug (e.g. 'ic-memo', 'covenant-check').",
        parameters: obj({ slug: str({ description: "Skill slug (without leading slash)" }) }),
        replay: "safe",
        label: (a) => `Load skill /${clean(a.slug)}`,
        argsPreview: (a) => `slug=${clean(a.slug)}`,
        gateArgs: (a) => ({ slug: clean(a.slug) }),
        run: async ({ core, task }, args) => {
          const res = await core.loadTaskSkill(task.taskId, { slug: clean(args.slug) });
          return { value: res as unknown as JsonValue, names: res.instructions };
        },
      },
      deps,
      { forceEager: true },
    ),
  ];
}
