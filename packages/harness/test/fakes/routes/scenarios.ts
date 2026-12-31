import { body, send } from "../http.ts";
import type { FakeCore } from "../core.ts";

import type { CoreRequest } from "../core-request.ts";

export async function routeScenarios(
  core: FakeCore,
  { req, res, url, parts }: CoreRequest,
): Promise<boolean> {
  if (req.method === "POST" && parts[1] === "tasks" && parts[3] === "scenarios" && parts.length === 4) {
    const t = core.tasks.get(parts[2]!);
    if (!t || t.status !== "running") {
      return send(res, 409, { detail: "task is no longer active" });
    }
    if (core.scenarioErrorOnce) {
      const err = core.scenarioErrorOnce;
      core.scenarioErrorOnce = null;
      return send(res, err.status, { detail: err.detail });
    }
    const b = await body(req);
    const id = `art_sc_${++core.n}`;
    const doc = (b?.document ?? {}) as Record<string, unknown>;
    const title = String(doc.title ?? "Calculator");
    const rec = {
      scenario_id: id,
      artifact_id: id,
      series_id: id,
      version: 1,
      title,
      url: `/scenarios/${id}`,
      document: doc,
      results: [{ name: "cover", label: "Interest cover", value: 3.5, text: "3.50x", tone: "good" }],
      label_ids: [11],
    };
    core.scenarios.set(id, rec);
    return send(res, 201, rec);
  }
  if (req.method === "POST" && parts[1] === "tasks" && parts[3] === "calculators" && parts[4] === "check") {
    const { text } = (await body(req)) ?? {};
    core.figureChecks.push(text);
    const ran = core.scenarioRuns.some((r) => r.slug === "fund-net-irr");
    return send(res, 200, { missing: ran || !/net irr/i.test(text) ? [] : core.missingFigures });
  }
  if (req.method === "GET" && parts[1] === "tasks" && parts[3] === "calculators" && parts.length === 4) {
    return send(res, 200, core.taskCalculators);
  }
  if (req.method === "POST" && parts[1] === "tasks" && parts[3] === "scenarios" && parts[4] === "list") {
    return send(res, 200, {
      calculators: core.taskCalculators,
      count: core.taskCalculators.length,
      label_ids: [],
    });
  }
  if (req.method === "POST" && parts[1] === "tasks" && parts[3] === "scenarios" && parts[4] === "run") {
    const b = (await body(req)) ?? {};
    core.scenarioRuns.push(b);
    return send(res, 200, {
      source: "library",
      ref_id: `clc_1@v1`,
      slug: b.slug ?? "fund-net-irr",
      scope: "division",
      version: 1,
      title: "Fund Net IRR",
      results: [{ name: "net_return", label: "Net LP return", value: 0.124, text: "12.40%", tone: "good" }],
      label_ids: [],
    });
  }
  if (req.method === "GET" && parts[1] === "tasks" && parts[3] === "scenarios" && parts.length === 5) {
    const rec = core.scenarios.get(parts[4]!);
    if (!rec) return send(res, 404, { detail: "calculator not found" });
    return send(res, 200, rec);
  }
  if (req.method === "POST" && parts[1] === "tasks" && parts[3] === "scenarios" && parts[5] === "update") {
    const prev = core.scenarios.get(parts[4]!);
    if (!prev) return send(res, 404, { detail: "calculator not found" });
    const b = await body(req);
    const id = `art_sc_${++core.n}`;
    const nextDoc = (b?.document ?? {
      ...prev.document,
      ...(b?.title ? { title: b.title } : {}),
    }) as Record<string, unknown>;
    const rec = {
      ...prev,
      scenario_id: id,
      artifact_id: id,
      version: prev.version + 1,
      title: String(nextDoc.title ?? prev.title),
      url: `/scenarios/${id}`,
      document: nextDoc,
    };
    core.scenarios.set(id, rec);
    return send(res, 201, rec);
  }
  if (req.method === "GET" && parts[1] === "tasks" && parts[3] === "calculators" && parts.length === 4) {
    return send(res, 200, core.taskCalculators);
  }
  if (req.method === "POST" && parts[1] === "tasks" && parts[3] === "scenarios" && parts[4] === "list") {
    return send(res, 200, {
      calculators: core.taskCalculators,
      count: core.taskCalculators.length,
      label_ids: [],
    });
  }
  if (req.method === "POST" && parts[1] === "tasks" && parts[3] === "scenarios" && parts[4] === "run") {
    const b = (await body(req)) ?? {};
    core.scenarioRuns.push(b);
    return send(res, 200, {
      source: "library",
      ref_id: `clc_1@v1`,
      slug: b.slug ?? "fund-net-irr",
      scope: "division",
      version: 1,
      title: "Fund Net IRR",
      results: [{ name: "net_return", label: "Net LP return", value: 0.124, text: "12.40%", tone: "good" }],
      label_ids: [],
    });
  }
  return false;
}
