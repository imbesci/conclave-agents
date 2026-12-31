import { body, send } from "../http.ts";
import type { FakeCore } from "../core.ts";

import type { CoreRequest } from "../core-request.ts";

export async function routeRooms(core: FakeCore, { req, res, url, parts }: CoreRequest): Promise<boolean> {
  if (
    req.method === "GET" &&
    parts[1] === "tasks" &&
    (parts[3] === "files" || parts[3] === "room-files") &&
    parts.length === 4
  ) {
    core.roomFilesAsked.push(parts[2]!);
    return send(res, 200, core.roomFiles);
  }
  if (
    req.method === "POST" &&
    parts[1] === "tasks" &&
    parts[3] === "room-files" &&
    parts[4] === "read" &&
    parts.length === 5
  ) {
    const t = core.tasks.get(parts[2]!);
    if (!t || t.status !== "running") return send(res, 409, { detail: "task is no longer active" });
    const b = (await body(req)) ?? {};
    core.roomFileReads.push({ task: parts[2]!, body: b });
    return send(res, 200, {
      artifact_id: b.artifact_id,
      name: "Indenture.pdf",
      kind: "pdf",
      page_count: 1000,
      text_state: "ready",
      error: "",
      notice: "",
      total_sections: 1000,
      next_section: null,
      chunks: [
        {
          id: `${b.artifact_id}#${(b.page ?? 1) - 1}`,
          page: b.page ?? 1,
          ord: (b.page ?? 1) - 1,
          heading: b.sheet ? `Sheet: ${b.sheet} · rows 1-2` : `Page ${b.page ?? 1}`,
          text: `Page ${b.page ?? 1}: Leverage shall not exceed 4.50 to 1.00.`,
        },
      ],
    });
  }
  if (
    req.method === "POST" &&
    parts[1] === "tasks" &&
    parts[3] === "room-files" &&
    parts[4] === "search" &&
    parts.length === 5
  ) {
    const t = core.tasks.get(parts[2]!);
    if (!t || t.status !== "running") return send(res, 409, { detail: "task is no longer active" });
    const b = (await body(req)) ?? {};
    core.roomFileSearches.push({ task: parts[2]!, body: b });
    return send(res, 200, { items: [] });
  }
  if (req.method === "POST" && parts[1] === "tasks" && parts[3] === "conclave" && parts.length === 5) {
    const t = core.tasks.get(parts[2]!);
    if (!t || t.status !== "running") return send(res, 409, { detail: "task is no longer active" });
    core.platformCalls.push({ task: parts[2]!, action: parts[4]!, body: (await body(req)) ?? {} });
    if (parts[4] === "start-session")
      return send(res, 200, { title: "Falcon", link: "/spaces/ps_7", note: "Private." });
    if (parts[4] === "needs-me")
      return send(res, 403, { detail: "What is waiting for a person is private." });
    return send(res, 200, {
      items: [
        {
          id: "msg_9",
          kind: "answer",
          title: "Falcon",
          excerpt: "4.4x",
          room: "Falcon",
          link: "/spaces/sp_2/messages/msg_9",
        },
      ],
      more: false,
      incomplete: false,
      problems: [],
      scope: "Searched everything core person can open in Conclave.",
    });
  }
  if (
    req.method === "POST" &&
    parts[1] === "tasks" &&
    parts[3] === "grids" &&
    (parts[4] === "list" || parts[4] === "read") &&
    parts.length === 5
  ) {
    const t = core.tasks.get(parts[2]!);
    if (!t || t.status !== "running") return send(res, 409, { detail: "task is no longer active" });
    const b = (await body(req)) ?? {};
    core.gridCalls.push({ task: parts[2]!, action: parts[4]!, body: b });
    if (parts[4] === "list") {
      return send(res, 200, {
        items: [
          {
            id: "grd_1",
            title: "Loan review",
            questions: ["Leverage", "Governing law"],
            files: 12,
            files_done: 12,
            flagged: 2,
          },
        ],
      });
    }
    return send(res, 200, {
      id: "grd_1#abc1234567",
      grid_id: b.grid_id ?? "grd_1",
      title: "Loan review",
      files_matching: 1,
      still_running: false,
      items: [
        {
          file: "Loan A.pdf",
          artifact_id: "art_1",
          answers: [{ question: "Leverage", answer: "4.5x", where: "p. 12", confidence: "high" }],
        },
      ],
    });
  }
  if (req.method === "GET" && parts[1] === "approvals" && parts.length === 3) {
    return send(res, 200, {
      approval_id: parts[2],
      task_id: "",
      status: core.approvals.get(parts[2]!) ?? "pending",
      approver: "ana",
    });
  }
  if (parts[1] === "tasks" && parts[3] === "monitors") {
    const b = req.method === "POST" ? await body(req) : undefined;
    core.monitorCalls.push({ method: req.method!, path: url.pathname, body: b });
    const reply = core.monitorReplies.shift() ?? {
      status: 201,
      data: {
        monitor_id: "mon_1",
        name: b?.name ?? "",
        state: "watching",
        link: "/monitors/mon_1",
        needs_confirmation: false,
      },
    };
    return send(res, reply.status, reply.data);
  }
  if (req.method === "GET" && parts[1] === "tasks" && parts.length === 3) {
    const t = core.tasks.get(parts[2]!);
    return t ? send(res, 200, t) : send(res, 404, {});
  }
  return false;
}
