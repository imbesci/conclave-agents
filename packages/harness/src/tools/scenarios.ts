/**
 * Agent tools for interactive scenario calculators (`scenarios.create`, `scenarios.read`, `scenarios.update`).
 *
 * A calculator is pure JSON data (never executable code): typed inputs with defaults and `EvidenceRef` sources,
 * named formulas in the safe expression language, outputs with thresholds, sensitivity tables, charts, and cases.
 */
import type { JsonValue } from "@earendil-works/chord/json";
import { arr, map, obj, opt, str, unknown } from "@earendil-works/pi-schema";

import { CoreHttpError } from "../core.ts";
import type { FeatureTool } from "./index.ts";

type ScenarioToolResponse = {
  scenario_id: string;
  artifact_id: string;
  series_id: string;
  version: number;
  title: string;
  url: string;
  results: { name: string; label: string; value: JsonValue; text: string; tone: string; reason?: string }[];
  headline?: { label: string; text: string; tone: string }[];
  warnings?: string[];
  label_ids?: number[];
  document?: JsonValue;
};

/** The calculator a call names. Without one the address would be the list of calculators, not a calculator. */
function scenarioId(args: Record<string, unknown>): string {
  const id = String(args.scenario_id ?? "").trim();
  if (!id) throw new Error("scenario_id is empty. Give the id that scenarios__create returned, such as art_...");
  return id;
}

function rethrowActionable(err: unknown): never {
  if (err instanceof CoreHttpError && (err.status === 422 || err.status === 400)) {
    const detail = err.detail as { problems?: string[]; message?: string } | string | undefined;
    if (detail && typeof detail === "object" && Array.isArray(detail.problems) && detail.problems.length) {
      throw new Error(
        `Calculator could not be saved — fix these problems and try again:\n- ${detail.problems.join("\n- ")}`,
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
  "Create an interactive scenario calculator with live sliders, sensitivity table, charts, saved cases, and Excel export.",
  "A calculator is pure JSON data (never code). Values outside formulas are written as a person says them (5 for 5%, 250 for 250 bps, '2026-12-31' for dates); inside formulas percent/bps inputs are automatically fractions (debt * rate needs no /100).",
  "Formulas allow arithmetic (+ - * / ^), comparisons (= != < <= > >=), and/or/not, if(test,a,b), min, max, sum, avg, round, abs, floor, ceil, sqrt, pow, exp, ln, npv, irr, xirr, pmt, pv, fv, lookup(table,key), date/year/month/day/edate/yearfrac, and per-period prev(name,start), at(series,n), first(series), last(series). NPV/IRR/PMT/PV/FV follow Excel conventions.",
  "Always attach `source` ({server, object_ref, quote, page?, sheet?, cell?, artifact_id?}) from a tool result you read in this run for any default taken from firm data; omit `source` for analyst assumptions.",
  "If the server returns validation problems, fix them and call scenarios__create again.",
  "Worked example:",
  '{"document":{"title":"Northwind Rate Shock","description":"Interest cover under SOFR shifts","inputs":[{"name":"ebitda","label":"LTM EBITDA","type":"currency","unit":"$m","default":80,"min":40,"max":140,"step":5,"source":{"server":"store1","object_ref":"exp-northwind","quote":"EBITDA $80m"}},{"name":"debt","label":"Floating debt","type":"currency","unit":"$m","default":300,"min":100,"max":500},{"name":"rate","label":"Base rate","type":"percent","default":7.5,"min":3,"max":12},{"name":"shock","label":"Rate shock","type":"bps","default":0,"min":-200,"max":400,"step":25}],"formulas":[{"name":"interest","label":"Annual interest","formula":"debt * (rate + shock)","format":"currency","unit":"$m"},{"name":"cover","label":"Interest cover","formula":"ebitda / interest","format":"multiple","decimals":2}],"outputs":[{"name":"cover","label":"Interest cover","format":"multiple","decimals":2,"good":">= 3","bad":"< 2","headline":true},{"name":"interest","label":"Annual interest","format":"currency","unit":"$m","headline":true}],"sensitivity":{"output":"cover","rows":{"input":"shock","values":[-100,0,100,200]},"columns":{"input":"ebitda","values":[60,80,100]}},"charts":[{"title":"Cover vs rate shock","type":"line","over":"shock","show":["cover"]}],"cases":[{"name":"Downside (+200 bps)","values":{"shock":200,"ebitda":70}}]}}',
].join(" ");

const scenarioCreate: FeatureTool = {
  name: "scenarios.create",
  description: CREATE_DESCRIPTION,
  parameters: obj({
    document: map(unknown(), {
      description:
        "Calculator JSON object with title, optional description/periods/tables/sensitivity/charts/cases, and required inputs, formulas, outputs.",
    }),
    note: opt(str({ description: "Optional short note recorded with v1." })),
  }),
  replay: "unsafe",
  label: (args) => {
    const doc = args.document as { title?: unknown } | undefined;
    const title = typeof doc?.title === "string" && doc.title.trim() ? doc.title.trim() : "calculator";
    return `Build calculator: ${title}`;
  },
  run: async ({ core, task }, args) => {
    try {
      const res = await core.taskCall<ScenarioToolResponse>(task.taskId, "POST", "/scenarios", {
        document: args.document,
        ...(typeof args.note === "string" && args.note.trim() ? { note: args.note.trim() } : {}),
      });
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

const scenarioRead: FeatureTool = {
  name: "scenarios.read",
  description:
    "Read an existing scenario calculator in this room by scenario_id (artifact_id or series_id) to inspect its inputs, formulas, outputs, and saved cases before updating it.",
  parameters: obj({
    scenario_id: str({ description: "The scenario's artifact_id or series_id (e.g. art_...)." }),
  }),
  replay: "safe",
  label: (args) => `Read calculator ${String(args.scenario_id ?? "")}`,
  run: async ({ core, task }, args) => {
    const id = scenarioId(args);
    const res = await core.taskCall<ScenarioToolResponse>(
      task.taskId,
      "GET",
      `/scenarios/${encodeURIComponent(id)}`,
    );
    return {
      value: res as unknown as JsonValue,
      detail: `${res.title} (v${res.version})`,
      labelIds: res.label_ids ?? [],
    };
  },
};

const scenarioUpdate: FeatureTool = {
  name: "scenarios.update",
  description:
    "Create a new version of an existing scenario calculator in this room. Pass either a full replacement `document` or partial fields (`title`, `description`, `periods`, `inputs`, `tables`, `formulas`, `outputs`, `sensitivity`, `charts`, `cases`, `add_cases`) to merge onto the current version. Always read the calculator first with scenarios__read.",
  parameters: obj({
    scenario_id: str({ description: "The existing calculator's artifact_id or series_id." }),
    document: opt(map(unknown(), { description: "Full replacement calculator document." })),
    title: opt(str({ description: "Updated calculator title." })),
    description: opt(str({ description: "Updated description." })),
    periods: opt(unknown({ description: "Updated periods object ({count, labels})." })),
    inputs: opt(arr(unknown(), { description: "Replacement inputs array." })),
    tables: opt(arr(unknown(), { description: "Replacement lookup tables array." })),
    formulas: opt(arr(unknown(), { description: "Replacement formulas array." })),
    outputs: opt(arr(unknown(), { description: "Replacement outputs array." })),
    sensitivity: opt(map(unknown(), { description: "Updated sensitivity table definition." })),
    charts: opt(arr(unknown(), { description: "Replacement charts array." })),
    cases: opt(arr(unknown(), { description: "Replacement saved cases array." })),
    add_cases: opt(arr(unknown(), { description: "Cases to add or overwrite by name while keeping other existing cases." })),
    note: opt(str({ description: "Short summary of what changed in this version." })),
  }),
  replay: "unsafe",
  label: (args) => `Update calculator ${String(args.scenario_id ?? "")}`,
  run: async ({ core, task }, args) => {
    const id = scenarioId(args);
    const payload: Record<string, unknown> = {};
    for (const key of [
      "document",
      "title",
      "description",
      "periods",
      "inputs",
      "tables",
      "formulas",
      "outputs",
      "sensitivity",
      "charts",
      "cases",
      "add_cases",
      "note",
    ]) {
      if (args[key] !== undefined) payload[key] = args[key];
    }
    try {
      const res = await core.taskCall<ScenarioToolResponse>(
        task.taskId,
        "POST",
        `/scenarios/${encodeURIComponent(id)}/update`,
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

export const SCENARIO_TOOLS: FeatureTool[] = [scenarioCreate, scenarioRead, scenarioUpdate];
