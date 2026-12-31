import type { JsonValue } from "@earendil-works/chord/json";
import type { ToolRegistration } from "@earendil-works/pi-durable";
import { obj, str } from "@earendil-works/pi-schema";
import { featureTool } from "./feature-tools.ts";
import type { FeatureTool } from "../../tools/types.ts";
import type { Deps } from "../dependencies.ts";
import { createArtifactSpec, reviseArtifactSpec } from "./artifact-specs.ts";

export function artifactTools(deps: Deps): ToolRegistration[] {
  const specs: FeatureTool[] = [
    {
      name: "artifacts.read",
      description:
        "Read an existing room artifact's exact inline content (chart JSON, HTML, SVG, Mermaid, Markdown) and open anchored review comments by artifact_id. Always call this before artifacts__revise so edits target the exact current text.",
      parameters: obj({
        artifact_id: str({
          description: "The artifact_id of the room artifact to read before revising or analyzing",
        }),
      }),
      replay: "safe",
      label: (a) => `Read artifact ${String(a.artifact_id ?? "")}`,
      argsPreview: (a) => `artifact=${String(a.artifact_id ?? "")}`,
      gateArgs: (a) => ({ artifact_id: a.artifact_id }),
      run: async ({ core, task }, args) => {
        const res = await core.readTaskArtifact(task.taskId, String(args.artifact_id ?? ""));
        return {
          value: res as unknown as JsonValue,
          detail: res.name || undefined,
          labelIds: res.label_ids ?? [],
        };
      },
    },
    createArtifactSpec(),
    reviseArtifactSpec(),
  ];
  return specs.map((s) => featureTool(s, deps, { forceEager: true }));
}
