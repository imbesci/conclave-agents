import type { JsonValue } from "@earendil-works/chord/json";
import { obj, oneOf, str, opt, arr } from "@earendil-works/pi-schema";
import { createHash } from "node:crypto";
import type { FeatureTool } from "../../tools/types.ts";

export function createArtifactSpec(): FeatureTool {
  return {
    name: "artifacts.create",
    description:
      "Create a versioned room file shown in this chat (interactive financial chart, sandboxed HTML/SVG brief, structured Markdown memo, or static Mermaid snippet). Inherits this task's IFC taint labels and undergoes DLP scanning.",
    descriptionIf: [
      {
        tool: "diagrams.create",
        text: "For whiteboards, diagrams, flowcharts, architecture maps, or entity charts, prefer diagrams__create (interactive collaborative Excalidraw canvas) instead of render_mode='mermaid'.",
      },
      {
        tool: "pages.publish",
        text: 'First decide what the person wants. Something to open, look at or use ("an artifact", a page, dashboard, app, game, explainer, 3D or anything interactive): that is a page with a link, so use pages__publish instead, even when they don\'t say page or link. A chart or memo to read in the chat, or a file (they say file, download, attach or .html, or want an existing file changed): use this. If an HTML request could be either, publish the page.',
      },
    ],
    parameters: obj({
      render_mode: oneOf(["chart", "html", "svg", "mermaid", "markdown"] as [
        "chart",
        "html",
        "svg",
        "mermaid",
        "markdown",
      ]),
      title: str({ description: "Short human-readable title shown in the room and Artifact Drawer" }),
      content: str({
        description:
          "Full artifact content. For render_mode='chart', a JSON object string with {type, title, subtitle?, xKey?, yLabel?, valuePrefix?, valueSuffix?, series: [{key, label, color?}], data: [{...}]} where type is one of bar|grouped_bar|stacked_bar|line|area|waterfall|scatter|donut. In a waterfall, set isTotal: true on each data row that is a total or subtotal (the opening and closing figures too) and isTotal: false on each change.",
      }),
      name: opt(str({ description: "Optional filename override (e.g. leverage-bridge.chart.json)" })),
      series_id: opt(str({ description: "Optional existing series_id to append a new version to" })),
      parent_artifact_id: opt(
        str({ description: "Optional parent artifact_id when superseding an earlier version" }),
      ),
      summary: opt(str({ description: "Optional short note describing this version" })),
    }),
    replay: "unsafe",
    label: (a) => `Create ${String(a.render_mode ?? "")} artifact: ${String(a.title ?? "").slice(0, 48)}`,
    gateArgs: (a) => {
      const content = typeof a.content === "string" ? a.content : "";
      return {
        render_mode: a.render_mode,
        title: a.title,
        name: a.name,
        series_id: a.series_id,
        parent_artifact_id: a.parent_artifact_id,
        summary: a.summary,
        content_sha256: "sha256:" + createHash("sha256").update(content, "utf8").digest("hex"),
        size_bytes: Buffer.byteLength(content, "utf8"),
      };
    },
    run: async ({ core, task }, args) => {
      const res = await core.createTaskArtifact(task.taskId, {
        render_mode: args.render_mode as "chart" | "html" | "svg" | "mermaid" | "markdown",
        title: String(args.title ?? ""),
        content: String(args.content ?? ""),
        name: typeof args.name === "string" ? args.name : undefined,
        series_id: typeof args.series_id === "string" ? args.series_id : undefined,
        parent_artifact_id: typeof args.parent_artifact_id === "string" ? args.parent_artifact_id : undefined,
        summary: typeof args.summary === "string" ? args.summary : undefined,
      });
      return {
        value: res as unknown as JsonValue,
        detail: `${res.name} (v${res.version})`,
        labelIds: res.label_ids ?? [],
        artifactIds: res.artifact_id ? [res.artifact_id] : [],
      };
    },
  };
}
export function reviseArtifactSpec(): FeatureTool {
  return {
    name: "artifacts.revise",
    description:
      "Revise an existing interactive artifact (chart, HTML, SVG, Mermaid, or Markdown) into a new version (v2, v3...) using surgical find/replace edits or full content while monotonically preserving parent IFC taint labels and version diffs.",
    parameters: obj({
      artifact_id: str({ description: "Existing artifact_id to revise into the next version" }),
      edits: opt(
        arr(
          obj({
            find: str({ description: "Exact substring to locate in the parent artifact's inline content" }),
            replace: str({ description: "Replacement substring" }),
          }),
        ),
      ),
      content: opt(
        str({ description: "Full replacement content (use only when surgical edits are impractical)" }),
      ),
      title: opt(str({ description: "Optional updated title" })),
      summary: opt(str({ description: "Short summary of what changed in this revision" })),
    }),
    replay: "unsafe",
    label: (a) => `Revise artifact ${String(a.artifact_id ?? "")}`,
    gateArgs: (a) => {
      const normEdits = Array.isArray(a.edits)
        ? (a.edits as Record<string, unknown>[]).map((e) => ({
            find: String(e?.find ?? ""),
            replace: String(e?.replace ?? ""),
          }))
        : [];
      const payload = a.content !== undefined ? String(a.content) : JSON.stringify(normEdits);
      return {
        artifact_id: a.artifact_id,
        ...(a.title !== undefined && a.title !== "" ? { title: a.title } : {}),
        ...(a.summary !== undefined && a.summary !== "" ? { summary: a.summary } : {}),
        content_sha256: "sha256:" + createHash("sha256").update(payload, "utf8").digest("hex"),
        size_bytes: Buffer.byteLength(payload, "utf8"),
      };
    },
    run: async ({ core, task }, args) => {
      const res = await core.reviseTaskArtifact(task.taskId, String(args.artifact_id ?? ""), {
        edits: args.edits as { find: string; replace: string }[] | undefined,
        content: typeof args.content === "string" ? args.content : undefined,
        title: typeof args.title === "string" ? args.title : undefined,
        summary: typeof args.summary === "string" ? args.summary : undefined,
      });
      return {
        value: res as unknown as JsonValue,
        detail: `${res.name} (v${res.version})`,
        labelIds: res.label_ids ?? [],
        artifactIds: res.artifact_id ? [res.artifact_id] : [],
      };
    },
  };
}
