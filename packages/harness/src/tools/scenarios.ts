/**
 * Agent tools for interactive scenario calculators (`scenarios.list`, `scenarios.run`, `scenarios.create`,
 * `scenarios.read`, `scenarios.update`).
 *
 * A calculator is pure JSON data (never executable code): typed inputs with defaults and `EvidenceRef` sources,
 * named formulas in the safe expression language, outputs with thresholds, sensitivity tables, charts, and cases.
 */
import type { JsonValue } from "@earendil-works/chord/json";
import { arr, bool, map, obj, oneOf, opt, str, unknown } from "@earendil-works/pi-schema";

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

type ScenarioListResponse = {
  calculators: Array<{
    source: "library" | "room";
    calc_id?: string;
    scenario_id?: string;
    slug?: string;
    scope: string;
    scope_label?: string;
    version: number;
    title: string;
    description?: string;
    when_to_use?: string;
    inputs?: JsonValue;
    outputs?: JsonValue;
  }>;
  count: number;
  label_ids?: number[];
};

type ScenarioRunResponse = {
  source: "library" | "room";
  ref_id: string;
  slug?: string;
  scope: string;
  version: number;
  title: string;
  document_sha256?: string;
  inputs_used?: JsonValue;
  results?: { name: string; label: string; value: JsonValue; text: string; tone: string; reason?: string }[];
  batch_results?: Array<{ label: string; inputs_used: JsonValue; results: JsonValue }>;
  working?: JsonValue;
  label_ids?: number[];
};

/** The calculator a call names. Without one the address would be the list of calculators, not a calculator. */
function scenarioId(args: Record<string, unknown>): string {
  const id = String(args.scenario_id ?? "").trim();
  if (!id) throw new Error("scenario_id is empty. Give the id that scenarios__create or scenarios__list returned, such as art_...");
  return id;
}

function rethrowActionable(err: unknown, verb: "saved" | "run" = "saved"): never {
  if (err instanceof CoreHttpError && (err.status === 422 || err.status === 400)) {
    const detail = err.detail as { problems?: string[]; message?: string } | string | undefined;
    if (detail && typeof detail === "object" && Array.isArray(detail.problems) && detail.problems.length) {
      throw new Error(
        `Calculator could not be ${verb} — fix these problems and try again:\n- ${detail.problems.join("\n- ")}`,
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

const scenarioList: FeatureTool = {
  name: "scenarios.list",
  description:
    "List discoverable library and room calculators available in this space with slug, when_to_use, inputs, and outputs.",
  parameters: obj({
    query: opt(str({ description: "Search text matching slug, title, description, when_to_use, or tags." })),
    scope: opt(oneOf(["all", "personal", "space", "group", "division", "global", "room"] as const)),
    include_room: opt(bool()),
  }),
  replay: "safe",
  label: (args) =>
    typeof args.query === "string" && args.query.trim()
      ? `Find calculators: ${args.query.trim()}`
      : "List available calculators",
  run: async ({ core, task }, args) => {
    const payload: Record<string, unknown> = {};
    if (typeof args.query === "string") payload.query = args.query;
    if (typeof args.scope === "string") payload.scope = args.scope;
    if (typeof args.include_room === "boolean") payload.include_room = args.include_room;
    const res = await core.taskCall<ScenarioListResponse>(task.taskId, "POST", "/scenarios/list", payload);
    const n = res.count ?? res.calculators?.length ?? 0;
    return {
      value: res as unknown as JsonValue,
      detail: `${n} calculator${n === 1 ? "" : "s"}`,
      labelIds: res.label_ids ?? [],
    };
  },
};

const scenarioRun: FeatureTool = {
  name: "scenarios.run",
  description:
    "Run a discoverable library calculator (`slug`/`calc_id`) or room calculator (`scenario_id`) read-only with `inputs` or `batch` (up to 50 cases). Human units: 5=5%, 250=250 bps.",
  parameters: obj({
    slug: opt(str({ description: "Library calculator slug." })),
    calc_id: opt(str({ description: "Library calc_id (clc_...)." })),
    scenario_id: opt(str({ description: "Room calculator id (art_...)." })),
    inputs: opt(map(unknown(), { description: "Input overrides." })),
    batch: opt(
      arr(
        obj({
          label: str(),
          inputs: map(unknown()),
        }),
        { description: "Up to 50 {label, inputs} cases." },
      ),
    ),
    sources: opt(map(unknown(), { description: "Optional input_name -> EvidenceRef map." })),
    include_working: opt(bool()),
  }),
  replay: "safe",
  label: (args) => {
    const target = String(args.slug ?? args.calc_id ?? args.scenario_id ?? "calculator").trim();
    const count = Array.isArray(args.batch) ? args.batch.length : 0;
    return count > 0 ? `Run calculator ${target} (${count} cases)` : `Run calculator ${target}`;
  },
  run: async ({ core, task }, args) => {
    const payload: Record<string, unknown> = {};
    for (const key of ["slug", "calc_id", "scenario_id", "inputs", "batch", "sources", "include_working"]) {
      if (args[key] !== undefined) payload[key] = args[key];
    }
    try {
      const res = await core.taskCall<ScenarioRunResponse>(task.taskId, "POST", "/scenarios/run", payload);
      const count = Array.isArray(res.batch_results) ? res.batch_results.length : 0;
      const detail = count > 0 ? `${res.title} v${res.version} · ${count} runs` : `${res.title} v${res.version}`;
      return {
        value: res as unknown as JsonValue,
        detail,
        labelIds: res.label_ids ?? [],
      };
    } catch (err) {
      rethrowActionable(err, "run");
    }
  },
};

const CREATE_DESCRIPTION = [
  "Create an interactive scenario calculator in this room with live sliders, sensitivity table, charts, saved cases, and Excel export.",
  "Pass either a full JSON `document` OR `from_slug` / `from_calc_id` (plus optional `defaults`, `cases`, `title`) to instantiate an approved discoverable library calculator directly into this room.",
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
    document: opt(
      map(unknown(), {
        description:
          "Calculator JSON object with title, optional description/periods/tables/sensitivity/charts/cases, and required inputs, formulas, outputs.",
      }),
    ),
    from_slug: opt(str({ description: "Instantiate an approved discoverable library calculator by slug." })),
    from_calc_id: opt(str({ description: "Instantiate an approved discoverable library calculator by calc_id." })),
    title: opt(str({ description: "Optional title override when instantiating from_slug/from_calc_id." })),
    description: opt(str({ description: "Optional description override when instantiating from_slug/from_calc_id." })),
    defaults: opt(map(unknown(), { description: "Optional input default overrides when instantiating from_slug/from_calc_id." })),
    cases: opt(arr(unknown(), { description: "Optional named cases override when instantiating from_slug/from_calc_id." })),
    note: opt(str({ description: "Optional short note recorded with v1." })),
  }),
  replay: "unsafe",
  label: (args) => {
    const doc = args.document as { title?: unknown } | undefined;
    const title =
      typeof args.title === "string" && args.title.trim()
        ? args.title.trim()
        : typeof doc?.title === "string" && doc.title.trim()
          ? doc.title.trim()
          : typeof args.from_slug === "string" && args.from_slug.trim()
            ? args.from_slug.trim()
            : "calculator";
    return `Build calculator: ${title}`;
  },
  run: async ({ core, task }, args) => {
    const payload: Record<string, unknown> = {};
    for (const key of ["document", "from_slug", "from_calc_id", "title", "description", "defaults", "cases"]) {
      if (args[key] !== undefined) payload[key] = args[key];
    }
    if (typeof args.note === "string" && args.note.trim()) payload.note = args.note.trim();
    try {
      const res = await core.taskCall<ScenarioToolResponse>(task.taskId, "POST", "/scenarios", payload);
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

export const SCENARIO_TOOLS: FeatureTool[] = [
  scenarioList,
  scenarioRun,
  scenarioCreate,
  scenarioRead,
  scenarioUpdate,
];
