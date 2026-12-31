import { oneLine } from "./one-line.ts";

export function describeRoomFiles(
  roomFiles:
    | {
        artifact_id: string;
        name: string;
        kind: string;
        size_bytes: number | null;
        page_count: number | null;
        uploaded_by: string | null;
        meta?: Record<string, unknown>;
        text_state?: string;
        notice?: string;
      }[]
    | never[],
) {
  const roomFilesSummary = roomFiles.length
    ? [
        "<uploaded_room_files>",
        "Uploaded files available in this room (use room_files__search / room_files__read or sandbox__load_data / sandbox__office_inspect with artifact_id):",
        ...roomFiles.map(
          (f) =>
            `- ${oneLine(f.name, 140)} (artifact_id=${f.artifact_id}, kind=${oneLine(f.kind, 32)}${f.page_count ? `, pages=${f.page_count}` : ""}${f.text_state && f.text_state !== "ready" ? `, text=${oneLine(f.text_state, 24)}` : ""}${f.notice ? `, note=${oneLine(f.notice, 120)}` : ""})`,
        ),
        "</uploaded_room_files>",
      ].join("\n")
    : undefined;
  return roomFilesSummary;
}
