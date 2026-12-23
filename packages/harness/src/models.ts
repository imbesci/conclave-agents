/**
 * Models. On AWS the agents call Claude through Amazon Bedrock (the pod's role, no API keys), with a frontier
 * model for the lead and an optional smaller/faster model for specialists. Locally and in tests a scripted planner
 * stands in: it searches every data tool it has, delegates computation to the analyst (who holds the sandbox),
 * sends an email when asked, and answers from what it found.
 */
import { createModels, type Models } from "@earendil-works/pi-ai/models";
import { amazonBedrockProvider } from "@earendil-works/pi-ai/providers/amazon-bedrock";
import {
  type FauxProviderHandle,
  type FauxResponseFactory,
  fauxAssistantMessage,
  fauxProvider,
  fauxText,
  fauxToolCall,
} from "@earendil-works/pi-ai/providers/faux";
import type { ModelRef } from "@earendil-works/pi-durable";
import { agent } from "@conclave/agent-defs";

export type ConclaveModels = {
  models: Models;
  model: ModelRef;
  specialistModel?: ModelRef;
  faux?: FauxProviderHandle;
  forRole?: (role: string) => ModelRef;
};

type Msg = { role: string; content?: unknown; toolName?: string; toolsAdded?: { name: string }[]; toolsRemoved?: { name: string }[] };

function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.filter((c) => c?.type === "text").map((c) => c.text as string).join("\n");
}

const STOP = new Set(
  "the a an and or of for to in on with about what which who how is are was were be me my our we us please find show give tell all any this that from by can you summarise summarize summary email send".split(" "),
);

export function keywords(prompt: string): string[] {
  const words = prompt.match(/[A-Za-z][A-Za-z0-9-]+/g) ?? [];
  const named = words.filter((w, i) => i > 0 && /^[A-Z]/.test(w) && !STOP.has(w.toLowerCase()));
  const pool = named.length ? named : words.filter((w) => w.length > 3 && !STOP.has(w.toLowerCase()));
  return [...new Set(pool)].slice(0, 4);
}

/** The scripted planner: one decision per model request, from the transcript alone. */
export const planner: FauxResponseFactory = (context) => {
  const messages = context.messages as unknown as Msg[];
  const tools = new Set<string>();
  for (const m of messages) {
    if (m.role !== "system") continue;
    for (const t of m.toolsAdded ?? []) tools.add(t.name);
    for (const t of m.toolsRemoved ?? []) tools.delete(t.name);
  }
  let lastUser = -1;
  messages.forEach((m, i) => {
    if (m.role === "user") lastUser = i;
  });
  const rawPrompt = lastUser >= 0 ? textOf(messages[lastUser]!.content) : "";
  const attachedMatch = /\n\n\[Attached room files:[\s\S]*$/.exec(rawPrompt);
  const prompt = attachedMatch ? rawPrompt.slice(0, attachedMatch.index).trim() : rawPrompt;
  const attachedArtId = /artifact_id=(art_[a-z0-9_-]+)/i.exec(attachedMatch?.[0] ?? "")?.[1];
  const results = messages.slice(lastUser + 1).filter((m) => m.role === "toolResult");
  const used = new Set(results.map((r) => r.toolName));
  const words = keywords(prompt);

  const reviseMatch = /\b(?:revise|update|fix|edit)\s+(?:artifact\s+)?(art_[a-z0-9_-]+)\b/i.exec(prompt);
  if (results.length === 0) {
    const calls = [];
    const skillMatch = /(?:^|\s)\/([a-z0-9][a-z0-9-]{1,47})\b|\b(?:use\s+skill|skill:)\s*([a-z0-9][a-z0-9-]{1,47})\b/i.exec(prompt);
    const skillSlug = (skillMatch?.[1] ?? skillMatch?.[2])?.toLowerCase();
    if (skillSlug && tools.has("skills__load")) {
      calls.push(fauxToolCall("skills__load", { slug: skillSlug }));
    }
    // HIGH 5: On revise prompts, read the artifact FIRST via artifacts__read so the edit derives from real content!
    if (reviseMatch && tools.has("artifacts__read")) {
      calls.push(fauxToolCall("artifacts__read", { artifact_id: reviseMatch[1]! }));
      return fauxAssistantMessage(calls, { stopReason: "toolUse" });
    }
    if (tools.has("store1__search")) calls.push(fauxToolCall("store1__search", { query: words.join(" or "), limit: 8 }));
    if (tools.has("docs__search")) calls.push(fauxToolCall("docs__search", { query: prompt, k: 4 }));
    if (tools.has("crm__search")) calls.push(fauxToolCall("crm__search", { query: words.join(" "), limit: 5 }));
    if (tools.has("room_files__search") && (attachedMatch || /\b(upload|uploaded|attached|file|sheet|spreadsheet|cim|deck|csv|xlsx)\b/i.test(prompt))) {
      calls.push(
        fauxToolCall("room_files__search", {
          query: words.join(" "),
          ...(attachedArtId ? { artifact_id: attachedArtId } : {}),
          k: 6,
        }),
      );
    }
    if (
      /\b(docx|word\s+(?:doc|document|memo|report|deliverable)|xlsx|excel|financial model|pptx|deck|slides|ic memo|pdf)\b/i.test(
        prompt,
      )
    ) {
      const fmt = /\b(docx|word\s+(?:doc|document|memo|report|deliverable))\b/i.test(prompt)
        ? "docx"
        : /\b(pptx|deck|slides)\b/i.test(prompt)
          ? "pptx"
          : /\b(pdf|ic memo)\b/i.test(prompt)
            ? "pdf"
            : "xlsx";
      if (tools.has("sandbox__render_deliverable")) {
        calls.push(
          fauxToolCall("sandbox__render_deliverable", {
            format: fmt,
            template: fmt === "xlsx" ? "financial_model" : "ic_memo",
            title: "Northwind Credit Analysis",
            subtitle: "Board-Ready Conclave Deliverable",
            sections: [
              {
                heading: "Executive Summary",
                bullets: [
                  "Northwind exposure verified inside Conclave compliance envelope.",
                  "All figures traced to live warehouse and research citations.",
                ],
              },
            ],
            tables: [
              {
                name: "Exposure Summary ($M)",
                columns: ["Facility", "Current ($M)", "Stress +200bp ($M)", "Variance ($M)"],
                rows: [
                  ["Term Loan A", 10.0, 11.5, "=C7-B7"],
                  ["Revolver", 5.0, 6.5, "=C8-B8"],
                ],
                total_row: true,
              },
            ],
          }),
        );
      } else if (tools.has("delegate")) {
        calls.push(fauxToolCall("delegate", { role: "analyst", task: prompt }));
      }
    } else if (
      tools.has("artifacts__create") &&
      /\b(chart|waterfall|graph|plot|dashboard|visual|mermaid|diagram|html\s+brief)\b/i.test(prompt)
    ) {
      if (/\b(mermaid|flowchart|diagram|sequence)\b/i.test(prompt)) {
        calls.push(
          fauxToolCall("artifacts__create", {
            render_mode: "mermaid",
            title: "Deal Approval & IFC Flow",
            content: [
              "flowchart LR",
              "  A[Room Query] --> B[Epoch & Barrier Check]",
              "  B --> C[Analyst Sandbox]",
              "  C --> D[DLP & Taint Gate]",
              "  D --> E[Split-Pane Artifact Drawer]",
            ].join("\n"),
            summary: "Generated Conclave deal architecture flow",
          }),
        );
      } else if (/\b(html\s+brief|dashboard)\b/i.test(prompt) && !/\b(chart|waterfall|bar|line|donut)\b/i.test(prompt)) {
        calls.push(
          fauxToolCall("artifacts__create", {
            render_mode: "html",
            title: "Northwind Credit Snapshot",
            content:
              "<!doctype html><html><body style='font-family:system-ui;padding:20px;color:#18181b'><h2>Northwind Credit Snapshot</h2><p>Net Leverage: <strong>4.4x</strong> &middot; Liquidity: <strong>$185M</strong></p></body></html>",
            summary: "Generated interactive HTML credit snapshot",
          }),
        );
      } else {
        const isWaterfall = /\b(waterfall|bridge)\b/i.test(prompt);
        const isLine = /\b(line|trend)\b/i.test(prompt);
        const isDonut = /\b(donut|pie|mix|breakdown)\b/i.test(prompt);
        const spec = isWaterfall
          ? {
              type: "waterfall",
              title: "Northwind Leverage Bridge",
              subtitle: "Pro-forma Debt / EBITDA (x)",
              xKey: "stage",
              valueSuffix: "x",
              series: [{ key: "val", label: "Leverage" }],
              data: [
                { stage: "Opening", val: 3.5 },
                { stage: "Add-on Debt", val: 0.9 },
                { stage: "EBITDA Growth", val: -0.3 },
                { stage: "Closing", val: 4.1, isTotal: true },
              ],
            }
          : isDonut
            ? {
                type: "donut",
                title: "Credit Exposure Mix",
                subtitle: "Commitment Share ($M)",
                xKey: "bucket",
                valuePrefix: "$",
                valueSuffix: "M",
                series: [{ key: "val", label: "Exposure" }],
                data: [
                  { bucket: "Term Loan A", val: 42.5 },
                  { bucket: "Revolver", val: 21.0 },
                  { bucket: "Senior Notes", val: 36.5 },
                ],
              }
            : isLine
              ? {
                  type: "line",
                  title: "Northwind EBITDA Trend",
                  subtitle: "Quarterly Run-Rate ($M)",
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
                }
              : {
                  type: "grouped_bar",
                  title: "Northwind Exposure vs Stress (+200bp)",
                  subtitle: "Facility Utilization ($M)",
                  xKey: "facility",
                  valuePrefix: "$",
                  valueSuffix: "M",
                  series: [
                    { key: "current", label: "Current" },
                    { key: "stress", label: "Stress +200bp" },
                  ],
                  data: [
                    { facility: "Term Loan A", current: 42.5, stress: 46.8 },
                    { facility: "Revolver", current: 18.0, stress: 24.5 },
                    { facility: "Bridge", current: 12.0, stress: 15.2 },
                  ],
                };
        calls.push(
          fauxToolCall("artifacts__create", {
            render_mode: "chart",
            title: spec.title,
            content: JSON.stringify(spec),
            summary: "Generated interactive financial chart",
          }),
        );
      }
    } else if (/\b(sum|total|calculate|compute)\b/i.test(prompt)) {
      if (tools.has("sandbox__python")) {
        calls.push(fauxToolCall("sandbox__python", { code: "print('ready')" }));
      } else if (tools.has("delegate")) {
        calls.push(fauxToolCall("delegate", { role: "analyst", task: prompt }));
      }
    }
    if (calls.length) return fauxAssistantMessage(calls, { stopReason: "toolUse" });
  }
  // Turn 2 after artifacts__read: dynamically derive a real surgical edit from the actual returned inline_content!
  if (reviseMatch && used.has("artifacts__read") && !used.has("artifacts__revise") && tools.has("artifacts__revise")) {
    const readRes = results.find((r) => r.toolName === "artifacts__read");
    if (readRes) {
      try {
        const parsed = JSON.parse(textOf(readRes.content)) as {
          artifact_id?: string;
          render_mode?: string;
          inline_content?: string | null;
        };
        const raw = parsed.inline_content ?? "";
        if (parsed.artifact_id && raw) {
          let edit: { find: string; replace: string } | null = null;
          // If prompt mentions changing a number (e.g. "to 4.8x"), find the last numeric value in the content!
          const targetNum = /\bto\s+(\d+(?:\.\d+)?)/i.exec(prompt)?.[1];
          const numMatch = targetNum ? raw.match(/\d+\.\d+/g) : null;
          if (targetNum && numMatch?.length) {
            const oldNum = numMatch[numMatch.length - 1]!;
            edit = { find: oldNum, replace: targetNum };
          } else if (parsed.render_mode === "chart") {
            const firstNum = raw.match(/\d+(?:\.\d+)?/);
            if (firstNum) {
              edit = { find: firstNum[0], replace: String(Number((Number(firstNum[0]) + 0.5).toFixed(2))) };
            }
          } else {
            const firstLine = raw.split("\n").find((l) => l.trim().length > 0);
            if (firstLine) {
              edit = { find: firstLine, replace: `${firstLine} (Revised)` };
            }
          }
          if (edit) {
            return fauxAssistantMessage(
              [
                fauxToolCall("artifacts__revise", {
                  artifact_id: parsed.artifact_id,
                  summary: "Applied revision after reading current artifact content",
                  edits: [edit],
                }),
              ],
              { stopReason: "toolUse" },
            );
          }
        }
      } catch {
        /* fall through to summary */
      }
    }
  }
  const email = /\bemail\s+([a-z][a-z0-9_-]*)/i.exec(prompt);
  if (email && tools.has("actions__email_send") && !used.has("actions__email_send")) {
    return fauxAssistantMessage(
      [fauxToolCall("actions__email_send", { to: [email[1]!.toLowerCase()], subject: "Conclave summary", body: summarise(results) })],
      { stopReason: "toolUse" },
    );
  }
  return fauxAssistantMessage([fauxText(summarise(results))]);
};

function summarise(results: Msg[]): string {
  const lines: string[] = [];
  for (const r of results) {
    const raw = textOf(r.content);
    try {
      const body = JSON.parse(raw) as {
        items?: Record<string, unknown>[];
        status?: string;
        slug?: string;
        name?: string;
        artifact_id?: string;
        title?: string;
        version?: number;
        render_mode?: string;
      };
      if (body.status) {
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
      for (const item of body.items ?? []) {
        const title = (item.title ?? item.group ?? item.path ?? item.stdout ?? "item") as string;
        const id = (item.id ?? item.doc_id ?? item.artifact_id ?? "") as string;
        lines.push(`- ${String(title).trim()}${id ? ` (${id})` : ""}`);
      }
    } catch {
      if (raw) lines.push(`${r.toolName}: ${raw.slice(0, 200)}`);
    }
  }
  return lines.length ? `Here is what I found:\n${[...new Set(lines)].slice(0, 20).join("\n")}` : "I found nothing relevant.";
}

export function createConclaveModels(kind = process.env.CONCLAVE_MODEL_PROVIDER ?? "scripted"): ConclaveModels {
  const models = createModels();
  if (kind === "bedrock") {
    models.setProvider(amazonBedrockProvider());
    const leadModel: ModelRef = { provider: "amazon-bedrock", modelId: process.env.CONCLAVE_MODEL_ID ?? "us.anthropic.claude-sonnet-4-5-20250929-v1:0" };
    const specialistModel: ModelRef = {
      provider: "amazon-bedrock",
      modelId: process.env.CONCLAVE_SPECIALIST_MODEL_ID ?? leadModel.modelId,
    };
    return {
      models,
      model: leadModel,
      specialistModel,
      forRole: (role: string) => (agent(role).modelTier === "specialist" ? specialistModel : leadModel),
    };
  }
  const faux = fauxProvider({ provider: "conclave-scripted", models: [{ id: "planner", contextWindow: 200_000, maxTokens: 8192 }] });
  models.setProvider(faux.provider);
  if (kind === "scripted") {
    const step: FauxResponseFactory = (...a) => {
      faux.appendResponses([step]);
      return planner(...a);
    };
    faux.setResponses([step]);
  }
  const ref: ModelRef = { provider: "conclave-scripted", modelId: "planner" };
  return { models, model: ref, specialistModel: ref, faux, forRole: () => ref };
}
