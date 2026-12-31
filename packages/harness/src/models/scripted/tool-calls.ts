import { fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { demoChartSpec } from "./demo-content.ts";
import { DEMO_LABEL } from "./demo.ts";

function addOfficeCalls(tools: Set<string>, prompt: string, calls: any[]) {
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
}

function addDiagramCalls(prompt: string, calls: any[]) {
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
}

export function planToolCalls({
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
    addOfficeCalls(tools, prompt, calls);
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
    addDiagramCalls(prompt, calls);
  } else if (/\b(sum|total|calculate|compute)\b/i.test(prompt) && tools.has("sandbox__python")) {
    calls.push(fauxToolCall("sandbox__python", { code: "print('ready')" }));
  }
}
