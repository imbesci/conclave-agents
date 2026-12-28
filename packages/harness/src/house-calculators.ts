/** What a run is told about calculators: the list, the figures one is required for, and the note when an answer skips it. */
import type { MissingHouseFigure, TaskCalculatorCatalogItem } from "./core.ts";

type OneLine = (raw: string | undefined, maxLen: number) => string;

/** core sends at most this many, so a full list means there may be more. */
const MOST_LISTED = 30;
/** Past this, the rest are listed by name only. The required ones come first and are always whole. */
const MAX_DETAIL_CHARS = 12_000;

/** The catalog entries, for the fenced block of things people wrote. */
export function calculatorsSummary(items: TaskCalculatorCatalogItem[], oneLine: OneLine): string | undefined {
  if (!items.length) return undefined;
  const names = (list: string[] | undefined) => (list ?? []).slice(0, 20).map((n) => oneLine(n, 48)).join(", ");
  let used = 0;
  const lines = items.map((c) => {
    const id = c.source === "library" && c.slug ? `slug=${oneLine(c.slug, 48)}` : `scenario_id=${oneLine(c.scenario_id, 64)}`;
    const head = `- ${id} [${oneLine(c.scope_label || c.scope, 40)}, v${c.version}] ${oneLine(c.title, 90)}`;
    const when = oneLine(c.when_to_use || c.description, 400);
    const detail = [
      when ? ` — ${when}` : "",
      c.inputs?.length ? ` | inputs: ${names(c.inputs)}` : "",
      c.outputs?.length ? ` | gives: ${names(c.outputs)}` : "",
    ].join("");
    if (!c.required_for?.length && used + detail.length > MAX_DETAIL_CHARS) return head;
    used += detail.length;
    return head + detail;
  });
  return [
    "<available_calculators>",
    "Calculators that work here (run one with scenarios__run and its slug or scenario_id; scenarios__list gives the full inputs):",
    ...lines,
    ...(items.length >= MOST_LISTED ? ["There may be more: search with scenarios__list."] : []),
    "</available_calculators>",
  ].join("\n");
}

/**
 * The rules for calculators. These are the firm's own words and stand outside the fenced block: which figure needs which
 * calculator went through approval, and nothing but the approved name and the slug is quoted here.
 */
export function calculatorRules(items: TaskCalculatorCatalogItem[], oneLine: OneLine, listFailed: boolean): string | undefined {
  if (!items.length && !listFailed) return undefined;
  const required = items.flatMap((c) =>
    c.source === "library" && c.slug ? (c.required_for ?? []).map((f) => `- ${oneLine(f, 60)}: \`${oneLine(c.slug, 48)}\` (${REQUIRED_BY[c.scope] ?? "a rule of this room"})`) : [],
  );
  return [
    "<calculator_rules>",
    "- When a calculator here works out what is asked, run it with scenarios__run instead of doing the sum yourself or in Python. Python is for getting its inputs ready and for what no calculator covers.",
    "- Give every input its real value from the conversation or a source. The result says which inputs were left at an example value: find those, or say in the answer that they are examples.",
    "- Put the `run_id` in backticks beside each figure you take from a run.",
    ...(listFailed ? ["- The list of calculators could not be loaded. Call scenarios__list before you work out a figure."] : []),
    ...(required.length
      ? [
          "These figures must come from their house calculator. This holds in every mode, for figures in files as well as in the answer, and for work you hand to a subagent (tell it the slug):",
          ...required,
          "Never state one of them from your own arithmetic. If an input can't be found, say what is missing instead. A figure that a source or the person gives can be quoted as theirs, with the source.",
        ]
      : []),
    "</calculator_rules>",
  ].join("\n");
}

const REQUIRED_BY: Record<string, string> = {
  global: "a rule of the firm", division: "a rule of the division", group: "a rule of the group", space: "a rule of this room",
};

/** Whether the second answer can stand for the first: one that shrank to a remark like "Done, updated." can't. */
export function isWholeAnswer(second: string, first: string): boolean {
  const [now, before] = [second.trim().length, first.trim().length];
  return now > 0 && (before < 200 || now >= before * 0.3);
}

const WHY = {
  not_run: "its house calculator was not run",
  example: "its house calculator was only run on example values",
  mismatch: "it is not what the house calculator gave",
} as const;

/** Sent once to an agent whose finished answer states a required figure without its calculator. */
export function houseCorrection(missing: MissingHouseFigure[], oneLine: OneLine): string {
  return [
    "[Check before your answer is posted] Your answer states figures that must come from a house calculator:",
    ...missing
      .slice(0, 10)
      .map(
        (m) =>
          `- ${oneLine(m.figure, 60)}${m.stated ? ` (you wrote ${oneLine(m.stated, 40)})` : ""}: ${WHY[m.status] ?? WHY.not_run}.${m.slug ? ` Run \`${oneLine(m.slug, 48)}\` with scenarios__run.` : ""}`,
      ),
    "Run what is missing with the real inputs, then write the whole answer again with the calculator's figures: only the new version is posted, so leave nothing out and don't refer to this note. Export any file again that holds a changed figure. If an input can't be found, say which one, and don't state the figure as if it came from the calculator.",
  ].join("\n");
}
