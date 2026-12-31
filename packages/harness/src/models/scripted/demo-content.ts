import { DEMO_LABEL } from "./demo.ts";
import { type Msg, textOf } from "./messages.ts";

export function summarise(results: Msg[]): string {
  const lines: string[] = [];
  for (const r of results) {
    const raw = textOf(r.content);
    try {
      const body = JSON.parse(raw) as Record<string, unknown>;
      if (typeof body.status === "string") {
        lines.push(`${r.toolName}: ${body.status}`);
        continue;
      }
      if (r.toolName === "skills__load" && body.slug) {
        lines.push(`- Applied skill /${body.slug} (${body.name ?? body.slug})`);
        continue;
      }
      if ((r.toolName === "artifacts__create" || r.toolName === "artifacts__revise") && body.artifact_id) {
        lines.push(
          `- ${r.toolName === "artifacts__revise" ? "Revised" : "Created"} ${body.render_mode ?? "artifact"} "${body.title ?? body.name ?? body.artifact_id}" v${body.version ?? 1} (${body.artifact_id})`,
        );
        continue;
      }
      for (const item of (body.items as Record<string, unknown>[] | undefined) ?? []) {
        const title = String(item.title ?? item.group ?? item.path ?? item.stdout ?? "item").trim();
        const id = String(item.id ?? item.doc_id ?? item.artifact_id ?? "");
        lines.push(`- ${title}${id ? ` (${id})` : ""}`);
      }
    } catch {
      if (raw) lines.push(`${r.toolName}: ${raw.slice(0, 200)}`);
    }
  }
  return lines.length
    ? `Here is what I found:\n${[...new Set(lines)].slice(0, 20).join("\n")}`
    : "I found nothing relevant.";
}
export function demoChartSpec(prompt: string): { title: string; [key: string]: unknown } {
  if (/\b(waterfall|bridge)\b/i.test(prompt)) {
    return {
      type: "waterfall",
      title: DEMO_LABEL,
      subtitle: "Example only: Pro-forma Debt / EBITDA (x)",
      xKey: "stage",
      valueSuffix: "x",
      series: [{ key: "val", label: "Leverage" }],
      data: [
        { stage: "Opening", val: 3.5 },
        { stage: "Add-on Debt", val: 0.9 },
        { stage: "EBITDA Growth", val: -0.3 },
        { stage: "Closing", val: 4.1, isTotal: true },
      ],
    };
  }
  if (/\b(donut|pie|mix|breakdown)\b/i.test(prompt)) {
    return {
      type: "donut",
      title: DEMO_LABEL,
      subtitle: "Example only: Commitment Share ($M)",
      xKey: "bucket",
      valuePrefix: "$",
      valueSuffix: "M",
      series: [{ key: "val", label: "Exposure" }],
      data: [
        { bucket: "Example A", val: 42.5 },
        { bucket: "Example B", val: 21.0 },
        { bucket: "Example C", val: 36.5 },
      ],
    };
  }
  if (/\b(line|trend)\b/i.test(prompt)) {
    return {
      type: "line",
      title: DEMO_LABEL,
      subtitle: "Example only: Quarterly Run-Rate ($M)",
      xKey: "quarter",
      valuePrefix: "$",
      valueSuffix: "M",
      series: [
        { key: "ebitda", label: "EBITDA" },
        { key: "fcf", label: "Free Cash Flow" },
      ],
      data: [
        { quarter: "Q1", ebitda: 48.2, fcf: 22.1 },
        { quarter: "Q2", ebitda: 51.6, fcf: 25.4 },
        { quarter: "Q3", ebitda: 54.0, fcf: 27.8 },
        { quarter: "Q4", ebitda: 57.5, fcf: 31.2 },
      ],
    };
  }
  return {
    type: "grouped_bar",
    title: DEMO_LABEL,
    subtitle: "Example only: Facility Utilization ($M)",
    xKey: "facility",
    valuePrefix: "$",
    valueSuffix: "M",
    series: [
      { key: "current", label: "Current" },
      { key: "stress", label: "Stress +200bp" },
    ],
    data: [
      { facility: "Example A", current: 42.5, stress: 46.8 },
      { facility: "Example B", current: 18.0, stress: 24.5 },
      { facility: "Example C", current: 12.0, stress: 15.2 },
    ],
  };
}
