import type { AssistantMessage } from "@earendil-works/pi-ai";
import {
  fauxAssistantMessage,
  fauxText,
  fauxToolCall,
  type FauxResponseFactory,
} from "@earendil-works/pi-ai/providers/faux";

type Msg = {
  role: string;
  content?: unknown;
  toolName?: string;
  toolsAdded?: { name: string }[];
  toolsRemoved?: { name: string }[];
};

function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((c) => c?.type === "text")
    .map((c) => c.text as string)
    .join("\n");
}

const STOP = new Set(
  "the a an and or of for to in on with about what which who how is are was were be me my our we us please find show give tell all any this that from by can you summarise summarize summary email send".split(
    " ",
  ),
);

export function keywords(prompt: string): string[] {
  const words = prompt.match(/[A-Za-z][A-Za-z0-9-]+/g) ?? [];
  const named = words.filter((w, i) => i > 0 && /^[A-Z]/.test(w) && !STOP.has(w.toLowerCase()));
  const pool = named.length ? named : words.filter((w) => w.length > 3 && !STOP.has(w.toLowerCase()));
  return [...new Set(pool)].slice(0, 4);
}

export function sampleFor(schema: any): any {
  if (!schema || typeof schema !== "object") return "sample";
  if (schema.const !== undefined) return schema.const;
  if (Array.isArray(schema.enum)) return schema.enum[0];
  const union = schema.anyOf ?? schema.oneOf;
  if (Array.isArray(union)) return sampleFor(union[0]);
  const type = Array.isArray(schema.type) ? schema.type[0] : schema.type;
  if (type === "object") {
    const props = schema.properties ?? {};
    return Object.fromEntries(((schema.required ?? []) as string[]).map((k) => [k, sampleFor(props[k])]));
  }
  if (type === "array") return Array.from({ length: schema.minItems ?? 0 }, () => sampleFor(schema.items));
  if (type === "number" || type === "integer") return Math.max(0, schema.minimum ?? 0);
  if (type === "boolean") return false;
  if (type === "null") return null;
  return "sample";
}

export const DEMO_LABEL = "DEMO DATA, not real figures";
export const DEMO_NOTICE =
  "Offline demo: no AI model is connected. This is a plain list of what the search returned, not an analysis.";

function summarise(results: Msg[]): string {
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

function demoChartSpec(prompt: string): { title: string; [key: string]: unknown } {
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

function readOpeningTurn({
  tools,
  attachedMatch,
  prompt,
  results,
  reviseMatch,
}: {
  tools: Set<string>;
  attachedMatch: RegExpExecArray | null;
  prompt: string;
  results: Msg[];
  reviseMatch: RegExpExecArray | null;
}) {
  const skillMatch =
    /(?:^|\s)\/([a-z0-9][a-z0-9-]{1,47})\b|\b(?:use\s+skill|skill:)\s*([a-z0-9][a-z0-9-]{1,47})\b/i.exec(
      prompt,
    );
  const skillSlug = (skillMatch?.[1] ?? skillMatch?.[2])?.toLowerCase();
  const cleanGreetingPrompt = prompt
    .trim()
    .replace(/^@(?:lead|assistant|conclave)\b[\s,:]*/i, "")
    .trim();
  const isGreeting =
    !attachedMatch &&
    !skillSlug &&
    !reviseMatch &&
    /^(hi(?:\s+there)?|hello(?:\s+there)?|hey(?:\s+there)?|yo|sup|good\s+(?:morning|afternoon|evening)|how\s+are\s+you|thanks|thank\s+you|ok|okay|ping|test)[!?. ]*$/i.test(
      cleanGreetingPrompt,
    );

  const officeRe =
    /\b(docx|word\s+(?:doc|document|memo|report|deliverable)|xlsx|excel|financial model|pptx|deck|slides|ic memo|pdf)\b/i;
  const diagramRe =
    /\b(whiteboard|excalidraw|architecture\s+diagram|system\s+diagram|entity\s+diagram|draw\s+(?:a\s+)?diagram)\b/i;
  const visualRe = /\b(chart|waterfall|graph|plot|dashboard|visual|mermaid|diagram|html\s+brief)\b/i;

  if (results.length === 0 && !isGreeting && tools.has("tool_search")) {
    const queries: string[] = [];
    if (reviseMatch) {
      if (!tools.has("artifacts__read")) queries.push("artifacts read revise");
    } else {
      if (!tools.has("store1__search")) queries.push("store1 docs crm search");
      if (officeRe.test(prompt) && !tools.has("sandbox__render_deliverable"))
        queries.push("sandbox render deliverable office");
      if (diagramRe.test(prompt) && !tools.has("diagrams__create"))
        queries.push("diagrams create whiteboard");
      if (visualRe.test(prompt) && !tools.has("artifacts__create"))
        queries.push("artifacts create chart diagram");
      if (/\bemail\s+[a-z][a-z0-9_-]*/i.test(prompt) && !tools.has("actions__email_send"))
        queries.push("actions email send");
    }
    if (queries.length > 0) {
      return {
        outcome: fauxAssistantMessage(
          queries.map((query) => fauxToolCall("tool_search", { query, limit: 8 })),
          { stopReason: "toolUse" },
        ) satisfies AssistantMessage,
      };
    }
  }
  return { skillSlug, isGreeting, officeRe, diagramRe, visualRe };
}

function planToolCalls({
  tools,
  attachedMatch,
  prompt,
  attachedArtId,
  words,
  officeRe,
  diagramRe,
  visualRe,
  calls,
}: {
  tools: Set<string>;
  attachedMatch: RegExpExecArray | null;
  prompt: string;
  attachedArtId: string | undefined;
  words: string[];
  officeRe: RegExp;
  diagramRe: RegExp;
  visualRe: RegExp;
  calls: any[];
}) {
  if (tools.has("docs__search")) calls.push(fauxToolCall("docs__search", { query: prompt, k: 4 }));
  if (tools.has("crm__search")) calls.push(fauxToolCall("crm__search", { query: words.join(" "), limit: 5 }));
  if (
    tools.has("room_files__search") &&
    (attachedMatch || /\b(upload|uploaded|attached|file|sheet|spreadsheet|cim|deck|csv|xlsx)\b/i.test(prompt))
  ) {
    calls.push(
      fauxToolCall("room_files__search", {
        query: words.join(" "),
        ...(attachedArtId ? { artifact_id: attachedArtId } : {}),
        k: 6,
      }),
    );
  }
  if (officeRe.test(prompt)) {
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
          title: DEMO_LABEL,
          subtitle: "Example file made by the offline demo",
          sections: [
            {
              heading: "About this file",
              bullets: [
                "No AI model is connected, so the offline demo made this example file.",
                "Every figure in it is invented. None of them comes from the firm's data.",
              ],
            },
          ],
          tables: [
            {
              name: "Demo data",
              columns: ["Facility", "Current ($M)", "Stress +200bp ($M)", "Variance ($M)"],
              rows: [
                ["Example facility A", 10.0, 11.5, "=C7-B7"],
                ["Example facility B", 5.0, 6.5, "=C8-B8"],
              ],
              total_row: true,
            },
          ],
        }),
      );
    }
  } else if (tools.has("diagrams__create") && diagramRe.test(prompt)) {
    calls.push(
      fauxToolCall("diagrams__create", {
        title: "DEMO: collaborative architecture diagram",
        description: "Example interactive diagram made by the offline demo",
        layout: "lr",
        nodes: [
          { id: "room", type: "rectangle", label: "Conclave Room\n(Humans + Agent)", color: "blue" },
          { id: "policy", type: "diamond", label: "Epoch &\nIFC Policy", color: "amber" },
          { id: "canvas", type: "rectangle", label: "Live Excalidraw\nCanvas", color: "green" },
        ],
        edges: [
          { from: "room", to: "policy", label: "Check access" },
          { from: "policy", to: "canvas", label: "Sync live" },
        ],
        note: "Example diagram made by the offline demo",
      }),
    );
  } else if (tools.has("artifacts__create") && visualRe.test(prompt)) {
    if (/\b(mermaid|flowchart|diagram|sequence)\b/i.test(prompt)) {
      calls.push(
        fauxToolCall("artifacts__create", {
          render_mode: "mermaid",
          title: "DEMO: example diagram",
          content:
            "flowchart LR\n  A[Room Query] --> B[Epoch & Barrier Check]\n  B --> C[Analyst Sandbox]\n  C --> D[DLP & Taint Gate]\n  D --> E[Split-Pane Artifact Drawer]",
          summary: "Example diagram made by the offline demo",
        }),
      );
    } else if (
      /\b(html\s+brief|dashboard)\b/i.test(prompt) &&
      !/\b(chart|waterfall|bar|line|donut)\b/i.test(prompt)
    ) {
      calls.push(
        fauxToolCall("artifacts__create", {
          render_mode: "html",
          title: DEMO_LABEL,
          content: `<!doctype html><html><body style='font-family:system-ui;padding:20px;color:#18181b'><h2>${DEMO_LABEL}</h2><p>No AI model is connected. The offline demo made this example page.</p><p>Example ratio: <strong>4.4x</strong> &middot; Example amount: <strong>$185M</strong></p></body></html>`,
          summary: "Example page made by the offline demo",
        }),
      );
    } else {
      const spec = demoChartSpec(prompt);
      calls.push(
        fauxToolCall("artifacts__create", {
          render_mode: "chart",
          title: spec.title,
          content: JSON.stringify(spec),
          summary: "Example chart made by the offline demo",
        }),
      );
    }
  } else if (/\b(sum|total|calculate|compute)\b/i.test(prompt) && tools.has("sandbox__python")) {
    calls.push(fauxToolCall("sandbox__python", { code: "print('ready')" }));
  }
}

function writeFinalAnswer({
  tools,
  prompt,
  results,
  nonSearchResults,
  used,
  reviseMatch,
}: {
  tools: Set<string>;
  prompt: string;
  results: Msg[];
  nonSearchResults: Msg[];
  used: Set<string | undefined>;
  reviseMatch: RegExpExecArray | null;
}) {
  if (
    reviseMatch &&
    used.has("artifacts__read") &&
    !used.has("artifacts__revise") &&
    tools.has("artifacts__revise")
  ) {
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
          const targetNum = /\bto\s+(\d+(?:\.\d+)?)/i.exec(prompt)?.[1];
          const numMatch = targetNum ? raw.match(/\d+\.\d+/g) : null;
          if (targetNum && numMatch?.length) {
            edit = { find: numMatch[numMatch.length - 1]!, replace: targetNum };
          } else if (parsed.render_mode === "chart") {
            const title = /"title"\s*:\s*"(?:[^"\\]|\\.)*/.exec(raw)?.[0];
            if (title) edit = { find: title, replace: `${title} (demo revision)` };
          } else {
            const firstLine = raw.split("\n").find((l) => l.trim().length > 0);
            if (firstLine) edit = { find: firstLine, replace: `${firstLine} (Revised)` };
          }
          if (edit) {
            return fauxAssistantMessage(
              [
                fauxToolCall("artifacts__revise", {
                  artifact_id: parsed.artifact_id,
                  summary: "Revised by the offline demo",
                  edits: [edit],
                }),
              ],
              { stopReason: "toolUse" },
            );
          }
        }
      } catch {}
    }
  }

  const email = /\bemail\s+([a-z][a-z0-9_-]*)/i.exec(prompt);
  if (email && tools.has("actions__email_send") && !used.has("actions__email_send")) {
    return fauxAssistantMessage(
      [
        fauxToolCall("actions__email_send", {
          to: [email[1]!.toLowerCase()],
          subject: "Conclave summary",
          body: summarise(nonSearchResults),
        }),
      ],
      { stopReason: "toolUse" },
    );
  }
  return fauxAssistantMessage([fauxText(`${DEMO_NOTICE}\n\n${summarise(nonSearchResults)}`)]);
}

export const planner: FauxResponseFactory = (context) => {
  const messages = context.messages as unknown as Msg[];
  const tools = new Set<string>();
  let resultSchema: unknown;
  for (const m of messages) {
    if (m.role !== "system") continue;
    for (const t of m.toolsAdded ?? []) {
      tools.add(t.name);
      if (t.name === "submit_result") resultSchema = (t as { parameters?: unknown }).parameters;
    }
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
  const nonSearchResults = results.filter((r) => r.toolName !== "tool_search");
  const used = new Set(results.map((r) => r.toolName));
  const words = keywords(prompt);

  if (resultSchema) {
    const file = /art_[a-z0-9_-]+/i.exec(prompt)?.[0];
    if (results.length === 0 && file && tools.has("room_files__read")) {
      return fauxAssistantMessage([fauxToolCall("room_files__read", { artifact_id: file })], {
        stopReason: "toolUse",
      });
    }
    return fauxAssistantMessage([fauxToolCall("submit_result", sampleFor(resultSchema))], {
      stopReason: "toolUse",
    });
  }

  const reviseMatch = /\b(?:revise|update|fix|edit)\s+(?:artifact\s+)?(art_[a-z0-9_-]+)\b/i.exec(prompt);
  const openingTurn = readOpeningTurn({ tools, attachedMatch, prompt, results, reviseMatch });
  if (openingTurn.outcome) return openingTurn.outcome;
  const { skillSlug, isGreeting, officeRe, diagramRe, visualRe } = openingTurn;

  if (nonSearchResults.length === 0) {
    const calls = [];
    if (skillSlug && tools.has("skills__load")) calls.push(fauxToolCall("skills__load", { slug: skillSlug }));
    if (isGreeting) {
      return fauxAssistantMessage([
        fauxText(
          "Hi! I'm Conclave's offline demo assistant. Ask me about firm exposures, research docs, uploaded files, or charts — or activate OpenRouter / Amazon Bedrock in Admin → Platform for live LLM conversations.",
        ),
      ]);
    }
    if (reviseMatch && tools.has("artifacts__read")) {
      calls.push(fauxToolCall("artifacts__read", { artifact_id: reviseMatch[1]! }));
      return fauxAssistantMessage(calls, { stopReason: "toolUse" });
    }
    if (tools.has("store1__search"))
      calls.push(fauxToolCall("store1__search", { query: words.join(" or "), limit: 8 }));
    planToolCalls({
      tools,
      attachedMatch,
      prompt,
      attachedArtId,
      words,
      officeRe,
      diagramRe,
      visualRe,
      calls,
    });
    if (calls.length) return fauxAssistantMessage(calls, { stopReason: "toolUse" });
  }

  return writeFinalAnswer({ tools, prompt, results, nonSearchResults, used, reviseMatch });
};
