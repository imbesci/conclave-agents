import type { JsonValue } from "@earendil-works/chord/json";
import type { ToolRegistration } from "@earendil-works/pi-durable";
import { obj, opt, str, int } from "@earendil-works/pi-schema";
import { featureTool } from "./feature-tools.ts";
import type { FeatureTool } from "../../tools/index.ts";
import type { Deps } from "../dependencies.ts";

export function roomFileTools(deps: Deps): ToolRegistration[] {
  const specs: FeatureTool[] = [
    {
      name: "room_files.search",
      description:
        "Search PDFs, Excel workbooks, CSVs, and notes uploaded directly to this room (current epoch only). Cite the ids of the sections you rely on.",
      parameters: obj({
        query: opt(str({ description: "Search terms (empty lists recent uploaded passages)" })),
        artifact_id: opt(
          str({ description: "Optional artifact_id to restrict search to one uploaded file" }),
        ),
        k: opt(int({ description: "Max passages to return (1-20)" })),
      }),
      replay: "safe",
      label: () => "Search uploaded room files",
      gateArgs: (args) => ({
        query: typeof args.query === "string" ? args.query : "",
        ...(typeof args.artifact_id === "string" ? { artifact_id: args.artifact_id } : {}),
        k: typeof args.k === "number" ? args.k : 8,
      }),
      run: async ({ core, task }, args) => {
        const res = await core.searchRoomFiles(task.taskId, {
          query: typeof args.query === "string" ? args.query : "",
          artifact_id: typeof args.artifact_id === "string" ? args.artifact_id : undefined,
          k: typeof args.k === "number" ? args.k : 8,
        });
        return { value: res as unknown as JsonValue, detail: `${res.items?.length ?? 0} passages` };
      },
    },
    {
      name: "room_files.read",
      description:
        "Read up to 40 sections of an uploaded room file by artifact_id, optionally jumping to a page or page range (page..to_page), a named Excel sheet, or continuing from from_section. Cite the ids of the sections you rely on.",
      parameters: obj({
        artifact_id: str({ description: "The artifact_id of the uploaded room file" }),
        page: opt(
          int({ description: "Optional 1-indexed starting PDF page, slide, or sheet number (e.g. 900)" }),
        ),
        to_page: opt(int({ description: "Optional 1-indexed ending page (inclusive) to read a page range" })),
        sheet: opt(str({ description: "Optional Excel worksheet name to read" })),
        from_section: opt(
          int({
            description:
              "Optional 0-based section offset (use next_section from the previous read to continue)",
          }),
        ),
      }),
      replay: "safe",
      label: () => "Read uploaded room file",
      run: async ({ core, task }, args) => {
        const res = await core.readRoomFile(task.taskId, {
          artifact_id: String(args.artifact_id ?? ""),
          ...(typeof args.page === "number" ? { page: args.page } : {}),
          ...(typeof args.to_page === "number" ? { to_page: args.to_page } : {}),
          ...(typeof args.sheet === "string" ? { sheet: args.sheet } : {}),
          ...(typeof args.from_section === "number" ? { from_section: args.from_section } : {}),
        });
        const chunks = Array.isArray((res as { chunks?: unknown[] }).chunks)
          ? `${(res as { chunks: unknown[] }).chunks.length} sections`
          : undefined;
        return { value: res as unknown as JsonValue, detail: chunks };
      },
    },
  ];
  return specs.map((s) => featureTool(s, deps, { forceEager: true }));
}
