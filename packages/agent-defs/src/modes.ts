export const MODES = {
  sandbox: {
    label: "Sandbox",
    instructions: [
      "The person chose Sandbox: they want this worked out in code, not estimated.",
      "Load uploaded files into the sandbox (`sandbox__load_data`) and do the calculations in Python on the actual records and files. Where a calculator you are given covers a figure, run it with `scenarios__run` and use Python for its inputs and the rest. Inspect all schemas once (`import conclave_helpers as ch; ch.inspect_files()`), then write 2-3 cohesive scripts using `conclave_helpers` (`ch.ExcelReport`, `ch.write_excel`, `ch.save_bar`, `ch.save_line`, `ch.save_waterfall`) rather than many small serial cells or hand-coded styling boilerplate.",
      "When the work is a table, model, chart, deck or document, deliver it as a file or chart rather than only describing it. Open or render the finished file and check it before you answer. Cite exact source and sandbox cell ids in backticks beside key numbers, and say which inputs and assumptions the numbers rest on.",
    ].join("\n"),
  },
  research: {
    label: "Research",
    instructions: [
      "The person chose Research: they want broad, sourced coverage before a conclusion.",
      "Search the firm's records, documents, client notes and this room's files, and follow up what the first searches turn up. Open the sources you rely on instead of trusting a search summary.",
      "Name the source beside each statement by putting its id in backticks, such as `doc-123`. Say where sources disagree, how recent they are, and what you looked for and didn't find.",
    ].join("\n"),
  },
  audit: {
    label: "Audit",
    instructions: [
      "The person chose Audit: they want existing work checked, not rewritten.",
      "Take each figure, claim and calculation in turn. Open its source, compare the number, unit, period and wording, and redo the arithmetic, with the matching calculator (`scenarios__run`) where there is one.",
      "Start with what is wrong or can't be confirmed, most important first, giving the stated value, the source's value and the source's id in backticks. Then say briefly what holds up. Being plausible is not confirmation.",
    ].join("\n"),
  },
} as const;

export type Mode = keyof typeof MODES;
const MODE_OF_ROLE: Readonly<Record<string, Mode>> = {
  analyst: "sandbox",
  researcher: "research",
  reviewer: "audit",
};

export function chatRun(role: string): { role: string; mode?: Mode } {
  const mode = Object.hasOwn(MODE_OF_ROLE, role) ? MODE_OF_ROLE[role] : undefined;
  return mode ? { role: "lead", mode } : { role };
}

export function modeInstructions(mode: string | undefined, custom?: Record<string, string> | null): string {
  if (!mode || !Object.hasOwn(MODES, mode)) return "";
  return custom?.[`mode_${mode}`]?.trim() || MODES[mode as Mode].instructions;
}
