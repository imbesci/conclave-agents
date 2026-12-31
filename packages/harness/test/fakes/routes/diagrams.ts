import { body, send } from "../http.ts";
import type { FakeCore } from "../core.ts";

import type { CoreRequest } from "../core-request.ts";

export async function routeDiagrams(core: FakeCore, { req, res, url, parts }: CoreRequest): Promise<boolean> {
  if (req.method === "GET" && parts[1] === "tasks" && parts[3] === "diagrams" && parts.length === 4) {
    const q = (url.searchParams.get("q") ?? "").toLowerCase();
    const latest = new Map<string, typeof core.diagrams extends Map<string, infer V> ? V : never>();
    for (const rec of core.diagrams.values()) {
      const cur = latest.get(rec.series_id);
      if (!cur || rec.version > cur.version) latest.set(rec.series_id, rec);
    }
    const matched = [...latest.values()].filter(
      (d) => !q || d.title.toLowerCase().includes(q) || d.description.toLowerCase().includes(q),
    );
    const items = matched.map((d) => ({
      diagram_id: d.diagram_id,
      series_id: d.series_id,
      version: d.version,
      title: d.title,
      description: d.description,
      node_count: d.summary.node_count,
      edge_count: d.summary.edge_count,
      url: d.url,
      created_at: new Date().toISOString(),
    }));
    const labelIds = [...new Set(matched.flatMap((d) => d.label_ids ?? []))].sort((a, b) => a - b);
    return send(res, 200, { diagrams: items, count: items.length, label_ids: labelIds });
  }
  if (req.method === "POST" && parts[1] === "tasks" && parts[3] === "diagrams" && parts.length === 4) {
    const t = core.tasks.get(parts[2]!);
    if (!t || t.status !== "running") {
      return send(res, 409, { detail: "task is no longer active" });
    }
    if (core.diagramErrorOnce) {
      const err = core.diagramErrorOnce;
      core.diagramErrorOnce = null;
      return send(res, err.status, { detail: err.detail });
    }
    const b = (await body(req)) ?? {};
    const id = `art_dg_${++core.n}`;
    const nodes = Array.isArray(b.nodes) ? b.nodes : [];
    const edges = Array.isArray(b.edges) ? b.edges : [];
    const rec = {
      diagram_id: id,
      artifact_id: id,
      series_id: id,
      version: 1,
      title: String(b.title ?? "Diagram"),
      description: String(b.description ?? ""),
      url: `/diagrams/${id}`,
      summary: { nodes, edges, node_count: nodes.length, edge_count: edges.length },
      label_ids: [13],
    };
    core.diagrams.set(id, rec);
    return send(res, 201, rec);
  }
  if (req.method === "GET" && parts[1] === "tasks" && parts[3] === "diagrams" && parts.length === 5) {
    const rec = core.diagrams.get(parts[4]!);
    if (!rec) return send(res, 404, { detail: "diagram not found" });
    return send(res, 200, rec);
  }
  if (req.method === "POST" && parts[1] === "tasks" && parts[3] === "diagrams" && parts[5] === "update") {
    const prev = core.diagrams.get(parts[4]!);
    if (!prev) return send(res, 404, { detail: "diagram not found" });
    const b = (await body(req)) ?? {};
    const id = `art_dg_${++core.n}`;
    const addedNodes = Array.isArray(b.add_nodes) ? b.add_nodes : [];
    const addedEdges = Array.isArray(b.add_edges) ? b.add_edges : [];
    const nextNodes = [...prev.summary.nodes, ...addedNodes];
    const nextEdges = [...prev.summary.edges, ...addedEdges];
    const rec = {
      ...prev,
      diagram_id: id,
      artifact_id: id,
      version: prev.version + 1,
      title: String(b.title ?? prev.title),
      description: String(b.description ?? prev.description),
      url: `/diagrams/${id}`,
      summary: {
        nodes: nextNodes,
        edges: nextEdges,
        node_count: nextNodes.length,
        edge_count: nextEdges.length,
      },
    };
    core.diagrams.set(id, rec);
    return send(res, 201, rec);
  }
  return false;
}
