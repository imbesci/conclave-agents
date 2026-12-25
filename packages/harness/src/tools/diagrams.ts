/**
 * Agent tools for interactive collaborative Excalidraw diagrams (`diagrams.list`, `diagrams.create`,
 * `diagrams.read`, `diagrams.update`).
 *
 * Agents draw with concise semantic primitives (`nodes`, `edges`, optional `layout`: `"lr"` | `"tb"` | `"grid"` | `"none"`)
 * or raw Excalidraw v2 elements; core compiles them into valid Excalidraw JSON with magnetically bound arrows and
 * centered container labels, enforces IFC labels and DLP scanning, and broadcasts updates live to every human
 * currently collaborating on the canvas.
 */
import type { JsonValue } from "@earendil-works/chord/json";
import { arr, bool, int, obj, oneOf, opt, str, unknown } from "@earendil-works/pi-schema";

import { CoreHttpError } from "../core.ts";
import type { FeatureTool } from "./index.ts";

type DiagramToolResponse = {
  diagram_id: string;
  artifact_id: string;
  series_id: string;
  version: number;
  title: string;
  url: string;
  summary?: JsonValue;
  has_unsaved_live_edits?: boolean;
  open_comments?: JsonValue;
  label_ids?: number[];
  elements?: JsonValue;
};

type DiagramListResponse = {
  diagrams: Array<{
    diagram_id: string;
    series_id: string;
    version: number;
    title: string;
    description: string;
    node_count: number;
    edge_count: number;
    url: string;
    created_at: string;
  }>;
  count: number;
  label_ids?: number[];
};

/** Require a non-empty diagram id so read/update never fall back to the list route. */
function diagramId(args: Record<string, unknown>): string {
  const id = String(args.diagram_id ?? "").trim();
  if (!id) {
    throw new Error("diagram_id is empty. Pass the id from diagrams__list or diagrams__create (e.g. art_...).");
  }
  return id;
}

function rethrowActionable(err: unknown): never {
  if (err instanceof CoreHttpError && (err.status === 422 || err.status === 400 || err.status === 409)) {
    const detail = err.detail as { problems?: string[]; message?: string } | string | undefined;
    if (detail && typeof detail === "object" && Array.isArray(detail.problems) && detail.problems.length) {
      throw new Error(
        `Diagram could not be saved — fix these problems and try again:\n- ${detail.problems.join("\n- ")}`,
      );
    }
    if (detail && typeof detail === "object" && typeof detail.message === "string") {
      throw new Error(detail.message);
    }
    if (typeof detail === "string") {
      throw new Error(detail);
    }
  }
  throw err;
}

const CREATE_DESCRIPTION = [
  "Create a new interactive, real-time collaborative Excalidraw diagram in this room that humans and agents can edit together live.",
  "Prefer this tool (over static Mermaid/SVG) whenever the user asks for a diagram, architecture map, flowchart, org/entity chart, or whiteboard they may want to edit or collaborate on.",
  "Author cleanly with semantic `nodes` and `edges` plus `layout` ('lr' left-to-right, 'tb' top-to-bottom, 'grid', or 'none' when giving explicit x/y).",
  "Each node: {id, type: 'rectangle'|'ellipse'|'diamond'|'text'|'frame', label, color?: 'blue'|'sky'|'indigo'|'purple'|'green'|'emerald'|'teal'|'amber'|'yellow'|'orange'|'red'|'rose'|'pink'|'slate'|'gray'|'white'|'#hex', x?, y?, width?, height?, frameId?, strokeStyle?: 'solid'|'dashed'|'dotted', fillStyle?: 'solid'|'hachure'|'cross-hatch'}.",
  "Each edge: {id?, from: '<node id>', to: '<node id>', label?, color?, strokeStyle?: 'solid'|'dashed'|'dotted', startArrowhead?, endArrowhead?: 'arrow'|'triangle'|'dot'|'bar'|null}.",
  "Arrows automatically attach magnetically to shapes and text labels auto-size and center. Frames automatically resize around member nodes that set frameId.",
  "If the server returns validation problems, fix them and call diagrams__create again.",
  "Worked example:",
  '{"title":"Credit Approval Flow","layout":"lr","nodes":[{"id":"zone","type":"frame","label":"Control Plane"},{"id":"req","type":"ellipse","label":"Deal Team\\nRequest","color":"blue"},{"id":"check","type":"diamond","label":"Policy\\nCheck?","color":"amber","frameId":"zone"},{"id":"comp","type":"rectangle","label":"Compliance\\nReview","color":"rose","frameId":"zone"},{"id":"done","type":"ellipse","label":"Approved","color":"green"}],"edges":[{"from":"req","to":"check","label":"Submit"},{"from":"check","to":"done","label":"Pass"},{"from":"check","to":"comp","label":"Escalate"},{"from":"comp","to":"done","label":"Sign-off"}]}',
].join(" ");

const diagramsList: FeatureTool = {
  name: "diagrams.list",
  description:
    "List interactive collaborative Excalidraw diagrams in the current room (returns diagram_id, series_id, version, title, node_count, edge_count). Use before diagrams__read or diagrams__update when you don't yet have the diagram_id.",
  parameters: obj({
    query: opt(str({ description: "Optional search filter matching diagram title or description." })),
  }),
  replay: "safe",
  label: (args) => (typeof args.query === "string" && args.query.trim() ? `List diagrams: ${args.query.trim()}` : "List room diagrams"),
  run: async ({ core, task }, args) => {
    const q = typeof args.query === "string" && args.query.trim() ? `?q=${encodeURIComponent(args.query.trim())}` : "";
    const res = await core.taskCall<DiagramListResponse>(task.taskId, "GET", `/diagrams${q}`);
    return {
      value: res as unknown as JsonValue,
      detail: `${res.count ?? res.diagrams?.length ?? 0} diagram${(res.count ?? 0) === 1 ? "" : "s"}`,
      labelIds: res.label_ids ?? [],
    };
  },
};

const diagramsCreate: FeatureTool = {
  name: "diagrams.create",
  description: CREATE_DESCRIPTION,
  parameters: obj({
    title: str({ description: "Short human-readable diagram title shown in the room, canvas header, and Diagrams list." }),
    description: opt(str({ description: "Optional concise summary of what the diagram illustrates." })),
    layout: opt(
      oneOf(["lr", "tb", "grid", "none"] as ["lr", "tb", "grid", "none"], {
        description: "Auto-layout direction for nodes without explicit x/y coordinates (default 'lr').",
      }),
    ),
    nodes: opt(arr(unknown(), { description: "Array of semantic node specs ({id, type, label, color?, x?, y?, width?, height?, frameId?})." })),
    edges: opt(arr(unknown(), { description: "Array of semantic edge specs ({id?, from, to, label?, color?, strokeStyle?})." })),
    elements: opt(arr(unknown(), { description: "Optional raw Excalidraw v2 elements for advanced custom geometry." })),
    note: opt(str({ description: "Optional short version note recorded with v1." })),
  }),
  replay: "unsafe",
  label: (args) => {
    const t = typeof args.title === "string" && args.title.trim() ? args.title.trim() : "diagram";
    return `Draw diagram: ${t}`;
  },
  run: async ({ core, task }, args) => {
    try {
      const payload: Record<string, unknown> = {
        title: args.title,
        ...(typeof args.description === "string" ? { description: args.description } : {}),
        ...(typeof args.layout === "string" ? { layout: args.layout } : {}),
        ...(Array.isArray(args.nodes) ? { nodes: args.nodes } : {}),
        ...(Array.isArray(args.edges) ? { edges: args.edges } : {}),
        ...(Array.isArray(args.elements) ? { elements: args.elements } : {}),
        ...(typeof args.note === "string" && args.note.trim() ? { note: args.note.trim() } : {}),
      };
      const res = await core.taskCall<DiagramToolResponse>(task.taskId, "POST", "/diagrams", payload);
      return {
        value: res as unknown as JsonValue,
        detail: `${res.title} (v${res.version})`,
        labelIds: res.label_ids ?? [],
        artifactIds: [res.artifact_id],
      };
    } catch (err) {
      rethrowActionable(err);
    }
  },
};

const diagramsRead: FeatureTool = {
  name: "diagrams.read",
  description:
    "Read an existing collaborative diagram in this room by diagram_id (or series_id), including any active unsaved live human edits on the canvas plus open review comments. Always call this before diagrams__update so your edits target current node/edge IDs.",
  parameters: obj({
    diagram_id: str({ description: "The diagram's artifact_id or series_id (e.g. art_...)." }),
    include_raw: opt(bool({ description: "Set true only when you need raw Excalidraw element JSON in addition to the semantic summary." })),
  }),
  replay: "safe",
  label: (args) => `Read diagram ${String(args.diagram_id ?? "")}`,
  run: async ({ core, task }, args) => {
    const id = diagramId(args);
    const qs = args.include_raw === true ? "?include_raw=true" : "";
    const res = await core.taskCall<DiagramToolResponse>(
      task.taskId,
      "GET",
      `/diagrams/${encodeURIComponent(id)}${qs}`,
    );
    return {
      value: res as unknown as JsonValue,
      detail: `${res.title} (v${res.version})${res.has_unsaved_live_edits ? " · live edits" : ""}`,
      labelIds: res.label_ids ?? [],
    };
  },
};

const diagramsUpdate: FeatureTool = {
  name: "diagrams.update",
  description:
    "Collaboratively update an existing diagram into a new version (v2, v3...) and stream the changes live to every person viewing the canvas. Preserves human drawings/freedraw strokes via surgical operations (add_nodes, update_nodes, remove_ids, add_edges, update_edges) and merges on top of any active live human edits by default (merge_live=true). Always call diagrams__read first.",
  parameters: obj({
    diagram_id: str({ description: "Existing diagram_id or series_id to update." }),
    title: opt(str({ description: "Optional updated diagram title." })),
    description: opt(str({ description: "Optional updated description." })),
    add_nodes: opt(arr(unknown(), { description: "New semantic nodes to add ({id?, type, label, color?, x?, y?, width?, height?, frameId?})." })),
    update_nodes: opt(arr(unknown(), { description: "Existing nodes to modify in place by id ({id, label?, color?, x?, y?, width?, height?, frameId?}). Connected arrows re-route automatically." })),
    remove_ids: opt(arr(str(), { description: "Node, edge, or element IDs to delete (also cleans up bound labels and attached arrows)." })),
    add_edges: opt(arr(unknown(), { description: "New edges to connect existing or newly added nodes ({id?, from, to, label?, color?, strokeStyle?})." })),
    update_edges: opt(arr(unknown(), { description: "Existing arrow IDs to relabel or restyle ({id, label?, color?, strokeStyle?})." })),
    elements: opt(arr(unknown(), { description: "Full replacement Excalidraw elements array (use only when a complete redraw is requested)." })),
    merge_live: opt(bool({ description: "Merge surgical edits on top of any unsaved live human canvas edits (default true)." })),
    expected_version: opt(int({ description: "Optional version number from diagrams__read; fails with 409 conflict if the diagram changed in between." })),
    note: opt(str({ description: "Short summary of what changed in this version." })),
  }),
  replay: "unsafe",
  label: (args) => `Update diagram ${String(args.diagram_id ?? "")}`,
  run: async ({ core, task }, args) => {
    const id = diagramId(args);
    const payload: Record<string, unknown> = {};
    for (const key of [
      "title",
      "description",
      "add_nodes",
      "update_nodes",
      "remove_ids",
      "add_edges",
      "update_edges",
      "elements",
      "merge_live",
      "expected_version",
      "note",
    ]) {
      if (args[key] !== undefined) payload[key] = args[key];
    }
    try {
      const res = await core.taskCall<DiagramToolResponse>(
        task.taskId,
        "POST",
        `/diagrams/${encodeURIComponent(id)}/update`,
        payload,
      );
      return {
        value: res as unknown as JsonValue,
        detail: `${res.title} (v${res.version})`,
        labelIds: res.label_ids ?? [],
        artifactIds: [res.artifact_id],
      };
    } catch (err) {
      rethrowActionable(err);
    }
  },
};

export const DIAGRAM_TOOLS: FeatureTool[] = [
  diagramsList,
  diagramsCreate,
  diagramsRead,
  diagramsUpdate,
];
