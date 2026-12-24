/**
 * Review grid tools for agents: list grids visible in the room and read checked, cited answers.
 *
 * Core enforces membership, private-room epochs, and label readability, and records every read in `read_log`
 * under server `grids` so answers carry the union of labels and citations open directly in the UI.
 */
import type { JsonValue } from "@earendil-works/chord/json";
import { arr, int, obj, oneOf, opt, str } from "@earendil-works/pi-schema";

import type { FeatureTool } from "./index.ts";

export const GRIDS_TOOLS: FeatureTool[] = [
  {
    name: "grids.list",
    description:
      "List review grids in this room that everyone here may see, with their titles, questions, progress, and flag counts.",
    parameters: obj({
      query: opt(str({ description: "Optional substring to filter review grids by title" })),
    }),
    replay: "safe",
    label: (a) =>
      typeof a.query === "string" && a.query.trim()
        ? `List review grids matching "${a.query.trim()}"`
        : "List review grids",
    run: async ({ core, task }, args) => {
      const query = typeof args.query === "string" ? args.query : "";
      const res = await core.taskCall<{ items?: unknown[] }>(task.taskId, "POST", "/grids/list", { query });
      const n = Array.isArray(res?.items) ? res.items.length : 0;
      return {
        value: res as JsonValue,
        detail: `${n} ${n === 1 ? "grid" : "grids"}`,
      };
    },
  },
  {
    name: "grids.read",
    description:
      "Read checked, cited answers from a review grid in this room. Filter by question titles/ids, file name, or only flagged / not-stated cells, and paginate with from_file when next_file is returned. Cite the returned id when relying on grid answers.",
    parameters: obj({
      grid_id: str({ description: "The grid_id of the review grid to read (from grids__list)" }),
      questions: opt(arr(str({ description: "Optional question titles or column_ids to include; omit for all" }))),
      file: opt(str({ description: "Optional substring of a file name to filter rows" })),
      only: opt(oneOf(["all", "flagged", "not_stated"] as const)),
      from_file: opt(int({ description: "Optional 0-based file offset to continue reading from next_file" })),
    }),
    replay: "safe",
    label: (a) => `Read review grid ${String(a.grid_id ?? "")}`.trim(),
    run: async ({ core, task }, args) => {
      const body: Record<string, unknown> = {
        grid_id: String(args.grid_id ?? ""),
      };
      if (Array.isArray(args.questions)) body.questions = args.questions;
      if (typeof args.file === "string") body.file = args.file;
      if (typeof args.only === "string") body.only = args.only;
      if (typeof args.from_file === "number") body.from_file = args.from_file;
      const res = await core.taskCall<{ items?: unknown[]; files_matching?: number }>(
        task.taskId,
        "POST",
        "/grids/read",
        body,
      );
      const n = Array.isArray(res?.items) ? res.items.length : 0;
      const total = typeof res?.files_matching === "number" ? res.files_matching : n;
      return {
        value: res as JsonValue,
        detail: total > n ? `${n} of ${total} files` : `${n} ${n === 1 ? "file" : "files"}`,
      };
    },
  },
];
