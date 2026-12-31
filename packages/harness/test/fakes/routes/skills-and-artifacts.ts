import { body, send } from "../http.ts";
import type { FakeCore } from "../core.ts";

import type { CoreRequest } from "../core-request.ts";

export async function routeSkillsAndArtifacts(
  core: FakeCore,
  { req, res, parts }: CoreRequest,
): Promise<boolean> {
  if (req.method === "GET" && parts[1] === "tasks" && parts[3] === "skills" && parts.length === 4) {
    core.skillsAsked.push(parts[2]!);
    return send(res, 200, core.skills);
  }
  if (req.method === "POST" && parts[1] === "tasks" && parts[3] === "skills" && parts[4] === "load") {
    const b = await body(req);
    const t = core.tasks.get(parts[2]!);
    if (!t || t.status !== "running") {
      return send(res, 409, { detail: "task is no longer active" });
    }
    core.skillLoads.push({ task: parts[2]!, slug: b?.slug });
    const sk = core.skills.find((x) => x.slug === b?.slug);
    return sk ? send(res, 200, sk) : send(res, 404, { detail: "unknown skill" });
  }
  if (req.method === "GET" && parts[1] === "tasks" && parts[3] === "artifacts" && parts.length === 5) {
    const t = core.tasks.get(parts[2]!);
    if (!t || t.status !== "running") {
      return send(res, 409, { detail: "task is no longer active" });
    }
    const art = core.artifacts.get(parts[4]!);
    if (!art) return send(res, 404, { detail: "unknown artifact" });
    return send(res, 200, { ...art, open_comments: [], chunks: [] });
  }
  if (req.method === "POST" && parts[1] === "tasks" && parts[3] === "artifacts" && parts.length === 4) {
    const t = core.tasks.get(parts[2]!);
    if (!t || t.status !== "running") {
      return send(res, 409, { detail: "task is no longer active" });
    }
    const b = await body(req);
    const id = `art_${++core.n}`;
    const seriesId = b?.series_id || id;
    const prevMax = [...core.artifacts.values()]
      .filter((a) => a.series_id === seriesId)
      .reduce((mx, a) => Math.max(mx, a.version), 0);
    const rec = {
      artifact_id: id,
      series_id: seriesId,
      version: prevMax + 1,
      parent_artifact_id: b?.parent_artifact_id ?? null,
      name: b?.name || `${b?.render_mode ?? "artifact"}.json`,
      title: b?.title || "Artifact",
      kind: b?.render_mode === "chart" ? "chart" : b?.render_mode || "text",
      render_mode: b?.render_mode || "chart",
      mime_type: b?.render_mode === "chart" ? "application/vnd.conclave.chart+json" : "text/plain",
      size_bytes: String(b?.content ?? "").length,
      label_ids: [1],
      content_sha256: `sha256:fake_${core.n}`,
      inline_content: String(b?.content ?? ""),
    };
    core.artifacts.set(id, rec);
    return send(res, 201, rec);
  }
  if (req.method === "POST" && parts[1] === "tasks" && parts[3] === "artifacts" && parts[5] === "revise") {
    const t = core.tasks.get(parts[2]!);
    if (!t || t.status !== "running") {
      return send(res, 409, { detail: "task is no longer active" });
    }
    const parent = core.artifacts.get(parts[4]!);
    if (!parent) return send(res, 404, { detail: "unknown artifact" });
    const b = await body(req);
    let nextContent = typeof b?.content === "string" ? b.content : parent.inline_content;
    for (const e of b?.edits ?? []) {
      if (!nextContent.includes(e.find)) {
        return send(res, 400, { detail: `edit target not found: ${e.find}` });
      }
      nextContent = nextContent.replace(e.find, e.replace);
    }
    const id = `art_${++core.n}`;
    const rec = {
      ...parent,
      artifact_id: id,
      version: parent.version + 1,
      parent_artifact_id: parent.artifact_id,
      title: b?.title || parent.title,
      size_bytes: nextContent.length,
      content_sha256: `sha256:fake_${core.n}`,
      inline_content: nextContent,
    };
    core.artifacts.set(id, rec);
    return send(res, 201, rec);
  }
  return false;
}
