/**
 * Models. Supports:
 * - Amazon Bedrock (IAM role on AWS, no API keys)
 * - OpenRouter (API key via OPENROUTER_API_KEY or admin-stored encrypted secret + any free-text model ID)
 * - Scripted local planner (deterministic offline demo / CI)
 *
 * All three real providers are registered on non-test runtimes so platform admins can switch between
 * scripted, OpenRouter, and Bedrock live from Admin -> Platform without restarting worker pods.
 */
import { InMemoryCredentialStore, type Api, type Model } from "@earendil-works/pi-ai";
import {
  clampThinkingLevel,
  createModels,
  getSupportedThinkingLevels,
  type Models,
  type Provider,
} from "@earendil-works/pi-ai/models";
import { amazonBedrockProvider } from "@earendil-works/pi-ai/providers/amazon-bedrock";
import { openrouterProvider } from "@earendil-works/pi-ai/providers/openrouter";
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

export const DEFAULT_BEDROCK_MODEL_ID = "us.anthropic.claude-sonnet-4-5-20250929-v1:0";
export const DEFAULT_OPENROUTER_MODEL_ID = "anthropic/claude-sonnet-4.5";

export const THINKING_LEVELS = [
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
] as const;

export type ThinkingLevel = (typeof THINKING_LEVELS)[number];

export function isValidThinkingLevel(v: unknown): v is ThinkingLevel {
  return (
    typeof v === "string" &&
    (THINKING_LEVELS as readonly string[]).includes(v)
  );
}

export type ModelOption = {
  id: string;
  name: string;
  group: string;
  reasoning: boolean;
  thinking_levels: ThinkingLevel[];
};

export type ModelsCatalog = {
  provider: "openrouter" | "bedrock" | "scripted";
  default_model: string;
  specialist_model: string;
  allow_custom: boolean;
  models: ModelOption[];
};

export type ConclaveModels = {
  models: Models;
  model: ModelRef;
  specialistModel?: ModelRef;
  faux?: FauxProviderHandle;
  forRole?: (role: string) => ModelRef;
  /** True when scripted/bedrock/openrouter are all registered and live runtimeConfig switching is enabled. */
  liveSwitchable?: boolean;
  /** Create an activation-scoped copy with its own isolated InMemoryCredentialStore (prevents concurrent key races). */
  forActivation?: () => ConclaveModels;
  /** Register any arbitrary OpenRouter model ID (falls back to openai-completions when not in the static catalog). */
  ensureOpenRouterModel?: (
    modelId: string,
    enableReasoning?: boolean,
  ) => Model<Api> | undefined;
  /** Set or clear the in-memory OpenRouter API key (overrides OPENROUTER_API_KEY env when set). */
  setOpenRouterKey?: (apiKey: string | undefined) => Promise<void>;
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

/** The smallest value that fits a JSON schema, so offline demos and tests can finish a background run. */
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

/** On everything the offline demo makes up, where nobody can miss it. */
export const DEMO_LABEL = "DEMO DATA, not real figures";
/** First line of every answer the offline demo gives. */
export const DEMO_NOTICE =
  "Offline demo: no AI model is connected. This is a plain list of what the search returned, not an analysis.";

/** The scripted planner: one decision per model request, from the transcript alone. */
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
      return fauxAssistantMessage([fauxToolCall("room_files__read", { artifact_id: file })], { stopReason: "toolUse" });
    }
    return fauxAssistantMessage([fauxToolCall("submit_result", sampleFor(resultSchema))], { stopReason: "toolUse" });
  }

  const reviseMatch = /\b(?:revise|update|fix|edit)\s+(?:artifact\s+)?(art_[a-z0-9_-]+)\b/i.exec(prompt);
  const skillMatch = /(?:^|\s)\/([a-z0-9][a-z0-9-]{1,47})\b|\b(?:use\s+skill|skill:)\s*([a-z0-9][a-z0-9-]{1,47})\b/i.exec(prompt);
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

  // When progressive tool_search is enabled, discover needed deferred tools on Turn 1 before calling them.
  if (results.length === 0 && !isGreeting && tools.has("tool_search")) {
    const queries: string[] = [];
    if (reviseMatch) {
      if (!tools.has("artifacts__read")) queries.push("artifacts read revise");
    } else {
      if (!tools.has("store1__search")) queries.push("store1 docs crm search");
      if (
        /\b(docx|word\s+(?:doc|document|memo|report|deliverable)|xlsx|excel|financial model|pptx|deck|slides|ic memo|pdf)\b/i.test(
          prompt,
        ) &&
        !tools.has("sandbox__render_deliverable")
      ) {
        queries.push("sandbox render deliverable office");
      }
      if (
        /\b(whiteboard|excalidraw|architecture\s+diagram|system\s+diagram|entity\s+diagram|draw\s+(?:a\s+)?diagram)\b/i.test(
          prompt,
        ) &&
        !tools.has("diagrams__create")
      ) {
        queries.push("diagrams create whiteboard");
      }
      if (
        /\b(chart|waterfall|graph|plot|dashboard|visual|mermaid|diagram|html\s+brief)\b/i.test(prompt) &&
        !tools.has("artifacts__create")
      ) {
        queries.push("artifacts create chart diagram");
      }
      if (/\bemail\s+[a-z][a-z0-9_-]*/i.test(prompt) && !tools.has("actions__email_send")) {
        queries.push("actions email send");
      }
    }
    if (queries.length > 0) {
      return fauxAssistantMessage(
        queries.map((query) => fauxToolCall("tool_search", { query, limit: 8 })),
        { stopReason: "toolUse" },
      );
    }
  }

  if (nonSearchResults.length === 0) {
    const calls = [];
    if (skillSlug && tools.has("skills__load")) {
      calls.push(fauxToolCall("skills__load", { slug: skillSlug }));
    }
    // Respond conversationally to simple greetings/small-talk without firing firm search tools.
    if (isGreeting) {
      return fauxAssistantMessage([
        fauxText(
          "Hi! I'm Conclave's offline demo assistant. Ask me about firm exposures, research docs, uploaded files, or charts — or activate OpenRouter / Amazon Bedrock in Admin → Platform for live LLM conversations.",
        ),
      ]);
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
    } else if (
      tools.has("diagrams__create") &&
      /\b(whiteboard|excalidraw|architecture\s+diagram|system\s+diagram|entity\s+diagram|draw\s+(?:a\s+)?diagram)\b/i.test(
        prompt,
      )
    ) {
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
    } else if (
      tools.has("artifacts__create") &&
      /\b(chart|waterfall|graph|plot|dashboard|visual|mermaid|diagram|html\s+brief)\b/i.test(prompt)
    ) {
      if (/\b(mermaid|flowchart|diagram|sequence)\b/i.test(prompt)) {
        calls.push(
          fauxToolCall("artifacts__create", {
            render_mode: "mermaid",
            title: "DEMO: example diagram",
            content: [
              "flowchart LR",
              "  A[Room Query] --> B[Epoch & Barrier Check]",
              "  B --> C[Analyst Sandbox]",
              "  C --> D[DLP & Taint Gate]",
              "  D --> E[Split-Pane Artifact Drawer]",
            ].join("\n"),
            summary: "Example diagram made by the offline demo",
          }),
        );
      } else if (/\b(html\s+brief|dashboard)\b/i.test(prompt) && !/\b(chart|waterfall|bar|line|donut)\b/i.test(prompt)) {
        calls.push(
          fauxToolCall("artifacts__create", {
            render_mode: "html",
            title: DEMO_LABEL,
            content:
              `<!doctype html><html><body style='font-family:system-ui;padding:20px;color:#18181b'><h2>${DEMO_LABEL}</h2><p>No AI model is connected. The offline demo made this example page.</p><p>Example ratio: <strong>4.4x</strong> &middot; Example amount: <strong>$185M</strong></p></body></html>`,
            summary: "Example page made by the offline demo",
          }),
        );
      } else {
        const isWaterfall = /\b(waterfall|bridge)\b/i.test(prompt);
        const isLine = /\b(line|trend)\b/i.test(prompt);
        const isDonut = /\b(donut|pie|mix|breakdown)\b/i.test(prompt);
        const spec = isWaterfall
          ? {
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
            }
          : isDonut
            ? {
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
              }
            : isLine
              ? {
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
                }
              : {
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
        calls.push(
          fauxToolCall("artifacts__create", {
            render_mode: "chart",
            title: spec.title,
            content: JSON.stringify(spec),
            summary: "Example chart made by the offline demo",
          }),
        );
      }
    } else if (/\b(sum|total|calculate|compute)\b/i.test(prompt)) {
      if (tools.has("sandbox__python")) {
        calls.push(fauxToolCall("sandbox__python", { code: "print('ready')" }));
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
            // Nobody named a figure, so none is changed: only the title shows that the edit worked.
            const title = /"title"\s*:\s*"(?:[^"\\]|\\.)*/.exec(raw)?.[0];
            if (title) edit = { find: title, replace: `${title} (demo revision)` };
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
                  summary: "Revised by the offline demo",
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
      [fauxToolCall("actions__email_send", { to: [email[1]!.toLowerCase()], subject: "Conclave summary", body: summarise(nonSearchResults) })],
      { stopReason: "toolUse" },
    );
  }
  return fauxAssistantMessage([fauxText(`${DEMO_NOTICE}\n\n${summarise(nonSearchResults)}`)]);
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

/** OpenRouter model IDs always carry a provider prefix, e.g. `anthropic/claude-sonnet-4.5` or `openai/gpt-4o`. */
export const OPENROUTER_MODEL_ID_RE = /^[A-Za-z0-9._-]+\/[A-Za-z0-9._:/+-]{1,180}$/;

export function isOpenRouterModelId(id: string | undefined): boolean {
  return Boolean(id && OPENROUTER_MODEL_ID_RE.test(id.trim()));
}

const CURATED_OPENROUTER: ReadonlyArray<{
  id: string;
  name: string;
  group: string;
}> = [
  { id: "anthropic/claude-opus-4.6", name: "Claude Opus 4.6", group: "Anthropic" },
  { id: "anthropic/claude-sonnet-4.6", name: "Claude Sonnet 4.6", group: "Anthropic" },
  { id: "anthropic/claude-sonnet-4.5", name: "Claude Sonnet 4.5", group: "Anthropic" },
  { id: "anthropic/claude-opus-4.5", name: "Claude Opus 4.5", group: "Anthropic" },
  { id: "anthropic/claude-haiku-4.5", name: "Claude Haiku 4.5", group: "Anthropic" },
  { id: "openai/gpt-5.4", name: "GPT-5.4", group: "OpenAI" },
  { id: "openai/gpt-5.2", name: "GPT-5.2", group: "OpenAI" },
  { id: "openai/gpt-5-mini", name: "GPT-5 Mini", group: "OpenAI" },
  { id: "openai/gpt-4.1", name: "GPT-4.1", group: "OpenAI" },
  { id: "google/gemini-3.1-pro-preview", name: "Gemini 3.1 Pro", group: "Google" },
  { id: "google/gemini-3.5-flash", name: "Gemini 3.5 Flash", group: "Google" },
  { id: "google/gemini-2.5-pro-preview", name: "Gemini 2.5 Pro", group: "Google" },
  { id: "deepseek/deepseek-r1-0528", name: "DeepSeek R1", group: "DeepSeek" },
];

const CURATED_BEDROCK: ReadonlyArray<{
  id: string;
  name: string;
  group: string;
}> = [
  { id: "us.anthropic.claude-opus-4-6-v1", name: "Claude Opus 4.6", group: "Anthropic" },
  { id: "us.anthropic.claude-sonnet-4-6", name: "Claude Sonnet 4.6", group: "Anthropic" },
  { id: "us.anthropic.claude-sonnet-4-5-20250929-v1:0", name: "Claude Sonnet 4.5", group: "Anthropic" },
  { id: "us.anthropic.claude-opus-4-5-20251101-v1:0", name: "Claude Opus 4.5", group: "Anthropic" },
  { id: "us.anthropic.claude-haiku-4-5-20251001-v1:0", name: "Claude Haiku 4.5", group: "Anthropic" },
  { id: "amazon.nova-pro-v1:0", name: "Amazon Nova Pro", group: "Amazon" },
  { id: "amazon.nova-2-lite-v1:0", name: "Amazon Nova 2 Lite", group: "Amazon" },
];

let cachedOpenRouterById: Map<string, Model<Api>> | undefined;
let cachedBedrockById: Map<string, Model<Api>> | undefined;

function openrouterCatalogMap(): Map<string, Model<Api>> {
  if (!cachedOpenRouterById) {
    cachedOpenRouterById = new Map(
      openrouterProvider()
        .getModels()
        .map((m) => [m.id, m]),
    );
  }
  return cachedOpenRouterById;
}

function bedrockCatalogMap(): Map<string, Model<Api>> {
  if (!cachedBedrockById) {
    cachedBedrockById = new Map(
      amazonBedrockProvider()
        .getModels()
        .map((m) => [m.id, m]),
    );
  }
  return cachedBedrockById;
}

function modelGroupFromId(id: string): string {
  const prefix = id.split("/")[0]?.toLowerCase() ?? "";
  if (prefix === "anthropic" || id.includes("anthropic")) return "Anthropic";
  if (prefix === "openai") return "OpenAI";
  if (prefix === "google") return "Google";
  if (prefix === "deepseek") return "DeepSeek";
  if (prefix === "meta-llama") return "Meta";
  if (prefix === "x-ai") return "xAI";
  if (id.startsWith("amazon.")) return "Amazon";
  return prefix ? prefix[0]!.toUpperCase() + prefix.slice(1) : "Custom";
}

function optionFromStaticModel(
  m: Model<Api>,
  displayName?: string,
  group?: string,
): ModelOption {
  const levels = getSupportedThinkingLevels(m) as ThinkingLevel[];
  return {
    id: m.id,
    name: displayName ?? m.name.replace(/^[A-Za-z0-9._-]+:\s*/, ""),
    group: group ?? modelGroupFromId(m.id),
    reasoning: Boolean(m.reasoning),
    thinking_levels: levels.length ? levels : ["off"],
  };
}

export function listAvailableModels(
  provider: "openrouter" | "bedrock" | "scripted",
  defaultModel?: string,
  specialistModel?: string,
): ModelsCatalog {
  if (provider === "scripted") {
    return {
      provider: "scripted",
      default_model: "planner",
      specialist_model: "planner",
      allow_custom: false,
      models: [
        {
          id: "planner",
          name: "Offline Demo Planner",
          group: "Demo",
          reasoning: false,
          thinking_levels: ["off"],
        },
      ],
    };
  }

  const byId =
    provider === "openrouter" ? openrouterCatalogMap() : bedrockCatalogMap();
  const curated =
    provider === "openrouter" ? CURATED_OPENROUTER : CURATED_BEDROCK;
  const fallbackDefault =
    provider === "openrouter"
      ? DEFAULT_OPENROUTER_MODEL_ID
      : DEFAULT_BEDROCK_MODEL_ID;
  const effDefault = defaultModel?.trim() || fallbackDefault;
  const effSpec = specialistModel?.trim() || effDefault;

  const seen = new Set<string>();
  const options: ModelOption[] = [];

  const pushExtra = (id: string) => {
    if (!id || seen.has(id)) return;
    if (curated.some((c) => c.id === id)) return;
    const mod = byId.get(id);
    if (mod) {
      seen.add(id);
      options.push(optionFromStaticModel(mod));
    } else if (provider === "openrouter" && isOpenRouterModelId(id)) {
      seen.add(id);
      options.push({
        id,
        name: id,
        group: modelGroupFromId(id),
        reasoning: true,
        thinking_levels: ["off", "minimal", "low", "medium", "high"],
      });
    }
  };

  pushExtra(effDefault);
  pushExtra(effSpec);

  for (const item of curated) {
    if (seen.has(item.id)) continue;
    const mod = byId.get(item.id);
    if (!mod) continue;
    seen.add(item.id);
    options.push(optionFromStaticModel(mod, item.name, item.group));
  }

  return {
    provider,
    default_model: effDefault,
    specialist_model: effSpec,
    allow_custom: provider === "openrouter",
    models: options,
  };
}

export function resolveEffectiveModelsCatalog(rtCfg?: {
  model_provider?: string;
  lead_model?: string;
  specialist_model?: string;
}): ModelsCatalog {
  const envRaw = (process.env.CONCLAVE_MODEL_PROVIDER ?? "scripted").trim();
  const envProvider: "openrouter" | "bedrock" | "scripted" =
    envRaw === "openrouter"
      ? "openrouter"
      : envRaw === "bedrock"
        ? "bedrock"
        : "scripted";
  const cfgProvider = rtCfg?.model_provider?.trim() ?? "";
  const provider: "openrouter" | "bedrock" | "scripted" = cfgProvider
    ? cfgProvider === "openrouter"
      ? "openrouter"
      : cfgProvider === "bedrock"
        ? "bedrock"
        : "scripted"
    : envProvider;

  if (provider === "openrouter") {
    const rawEnvLead = process.env.CONCLAVE_MODEL_ID?.trim();
    const envLead =
      rawEnvLead && isOpenRouterModelId(rawEnvLead)
        ? rawEnvLead
        : DEFAULT_OPENROUTER_MODEL_ID;
    const rawEnvSpec = process.env.CONCLAVE_SPECIALIST_MODEL_ID?.trim();
    const envSpec =
      rawEnvSpec && isOpenRouterModelId(rawEnvSpec) ? rawEnvSpec : envLead;
    const rawCfgLead = rtCfg?.lead_model?.trim();
    const defaultModel =
      !rawCfgLead || (!cfgProvider && !isOpenRouterModelId(rawCfgLead))
        ? envLead
        : rawCfgLead;
    const rawCfgSpec = (rtCfg?.specialist_model || rtCfg?.lead_model)?.trim();
    const specialistModel =
      !rawCfgSpec || (!cfgProvider && !isOpenRouterModelId(rawCfgSpec))
        ? envSpec
        : rawCfgSpec;
    return listAvailableModels("openrouter", defaultModel, specialistModel);
  }

  if (provider === "bedrock") {
    const byId = bedrockCatalogMap();
    const envLead =
      process.env.CONCLAVE_MODEL_ID?.trim() || DEFAULT_BEDROCK_MODEL_ID;
    const envSpec =
      process.env.CONCLAVE_SPECIALIST_MODEL_ID?.trim() || envLead;
    const cfgLead = rtCfg?.lead_model?.trim();
    const cfgSpec = rtCfg?.specialist_model?.trim();
    const defaultModel =
      cfgLead && byId.has(cfgLead) ? cfgLead : envLead;
    const specialistModel =
      cfgSpec && byId.has(cfgSpec) ? cfgSpec : envSpec;
    return listAvailableModels("bedrock", defaultModel, specialistModel);
  }

  return listAvailableModels("scripted");
}

/** Validate a user-supplied per-run model override against the active provider. Returns an error string if invalid. */
export function validateModelOverride(
  provider: "openrouter" | "bedrock" | "scripted",
  modelId: string | undefined,
): string | undefined {
  const id = modelId?.trim();
  if (!id) return undefined;
  if (id.length > 200) return "model_id must be 200 characters or fewer";
  if (provider === "scripted") return undefined;
  if (provider === "openrouter") {
    if (!isOpenRouterModelId(id)) {
      return `Invalid OpenRouter model ID "${id}". Enter a model ID such as "anthropic/claude-sonnet-4.5" or "openai/gpt-5.4".`;
    }
    return undefined;
  }
  if (!bedrockCatalogMap().has(id)) {
    return `Unrecognized Amazon Bedrock model ID "${id}". Choose a model from the available Bedrock catalog.`;
  }
  return undefined;
}

export { clampThinkingLevel };

/** OpenRouter sets credit aside for the longest answer a call may give, and refuses the call when the balance can't cover
 * it. Some models allow about a million tokens, so ask for no more than an answer here ever needs. */
export const MAX_OUTPUT_TOKENS = 65_536;

/** Why a run stopped, in words for the person who asked. */
export function failureReason(reason: string, detail?: unknown): string {
  if (reason !== "model_error") return reason;
  const said = typeof detail === "string" ? detail : detail == null ? "" : JSON.stringify(detail);
  const status = /^\s*(\d{3})\b/.exec(said)?.[1];
  if (status === "402" || /requires more credits|insufficient credits/i.test(said))
    return "the model account has run low on credit. An admin can add credit, or you can pick a cheaper model and ask again";
  if (status === "429") return "the model is getting too many requests right now. Try again in a minute, or pick another model";
  if (status === "401" || status === "403") return "the model provider refused the saved key. An admin can check it in Admin, Platform";
  return "the model returned an error. Try again, or pick another model";
}

function createConclaveOpenRouterProvider() {
  const base = openrouterProvider();
  const customBaseUrl =
    process.env.OPENROUTER_BASE_URL?.trim().replace(/\/+$/, "") || undefined;
  const effectiveBaseUrl =
    customBaseUrl ?? base.baseUrl ?? "https://openrouter.ai/api/v1";
  const dynamicModels = new Map<string, Model<"openai-completions">>();

  const applyBase = <T extends Model<Api>>(m: T): T => ({
    ...m,
    ...(customBaseUrl ? { baseUrl: customBaseUrl } : {}),
    maxTokens: Math.min(m.maxTokens, MAX_OUTPUT_TOKENS),
  });

  const ensureModel = (
    rawId: string,
    enableReasoning = false,
  ): Model<Api> | undefined => {
    const id = rawId.trim();
    if (!id || !OPENROUTER_MODEL_ID_RE.test(id)) return undefined;
    const existing = base.getModels().find((m) => m.id === id);
    if (existing) return applyBase(existing);
    let dyn = dynamicModels.get(id);
    if (!dyn) {
      dyn = {
        id,
        name: id,
        api: "openai-completions",
        provider: "openrouter",
        baseUrl: effectiveBaseUrl,
        reasoning: enableReasoning,
        input: ["text", "image"],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: 128_000,
        maxTokens: 16_384,
      };
      dynamicModels.set(id, dyn);
    } else if (enableReasoning && !dyn.reasoning) {
      dyn = { ...dyn, reasoning: true };
      dynamicModels.set(id, dyn);
    }
    return dyn;
  };

  const provider: Provider<"anthropic-messages" | "openai-completions"> = {
    ...base,
    baseUrl: effectiveBaseUrl,
    getModels: () => [
      ...base.getModels().map((m) => applyBase(m)),
      ...dynamicModels.values(),
    ],
    getAllModels: () => [
      ...(base.getAllModels ? base.getAllModels() : base.getModels()).map((m) =>
        "maxTokens" in m ? applyBase(m as Model<Api>) : m,
      ) as ReturnType<NonNullable<typeof base.getAllModels>>,
      ...dynamicModels.values(),
    ],
  };

  return { provider, ensureModel };
}

export function createConclaveModels(
  kind = process.env.CONCLAVE_MODEL_PROVIDER ?? "scripted",
): ConclaveModels {
  const credentials = new InMemoryCredentialStore();
  const models = createModels({ credentials });
  const setOpenRouterKey = async (apiKey: string | undefined): Promise<void> => {
    const cleaned = apiKey?.trim();
    if (cleaned) {
      await credentials.modify("openrouter", async () => ({
        type: "api_key",
        key: cleaned,
      }));
    } else {
      await credentials.delete("openrouter");
    }
  };

  if (kind === "faux") {
    const faux = fauxProvider({
      provider: "conclave-scripted",
      models: [{ id: "planner", contextWindow: 200_000, maxTokens: 8192 }],
    });
    models.setProvider(faux.provider);
    const ref: ModelRef = { provider: "conclave-scripted", modelId: "planner" };
    return {
      models,
      model: ref,
      specialistModel: ref,
      faux,
      forRole: () => ref,
      liveSwitchable: false,
    };
  }

  // Register all three providers so platform_config.model_provider can switch live without worker restarts.
  models.setProvider(amazonBedrockProvider());
  const openrouter = createConclaveOpenRouterProvider();
  models.setProvider(openrouter.provider);
  const faux = fauxProvider({
    provider: "conclave-scripted",
    models: [{ id: "planner", contextWindow: 200_000, maxTokens: 8192 }],
  });
  const step: FauxResponseFactory = (...a) => {
    faux.appendResponses([step]);
    return planner(...a);
  };
  faux.setResponses([step]);
  models.setProvider(faux.provider);

  if (kind === "bedrock") {
    const leadModel: ModelRef = {
      provider: "amazon-bedrock",
      modelId: process.env.CONCLAVE_MODEL_ID?.trim() || DEFAULT_BEDROCK_MODEL_ID,
    };
    const specialistModel: ModelRef = {
      provider: "amazon-bedrock",
      modelId: process.env.CONCLAVE_SPECIALIST_MODEL_ID?.trim() || leadModel.modelId,
    };
    return {
      models,
      model: leadModel,
      specialistModel,
      faux,
      forRole: (role: string) =>
        agent(role).modelTier === "specialist" ? specialistModel : leadModel,
      liveSwitchable: true,
      forActivation: () => createConclaveModels("bedrock"),
      ensureOpenRouterModel: openrouter.ensureModel,
      setOpenRouterKey,
    };
  }

  if (kind === "openrouter") {
    const rawLead = process.env.CONCLAVE_MODEL_ID?.trim();
    const leadId =
      rawLead && isOpenRouterModelId(rawLead) ? rawLead : DEFAULT_OPENROUTER_MODEL_ID;
    const rawSpec = process.env.CONCLAVE_SPECIALIST_MODEL_ID?.trim();
    const specId = rawSpec && isOpenRouterModelId(rawSpec) ? rawSpec : leadId;
    openrouter.ensureModel(leadId);
    openrouter.ensureModel(specId);
    const leadModel: ModelRef = { provider: "openrouter", modelId: leadId };
    const specialistModel: ModelRef = { provider: "openrouter", modelId: specId };
    return {
      models,
      model: leadModel,
      specialistModel,
      faux,
      forRole: (role: string) =>
        agent(role).modelTier === "specialist" ? specialistModel : leadModel,
      liveSwitchable: true,
      forActivation: () => createConclaveModels("openrouter"),
      ensureOpenRouterModel: openrouter.ensureModel,
      setOpenRouterKey,
    };
  }

  const ref: ModelRef = { provider: "conclave-scripted", modelId: "planner" };
  return {
    models,
    model: ref,
    specialistModel: ref,
    faux,
    forRole: () => ref,
    liveSwitchable: true,
    forActivation: () => createConclaveModels("scripted"),
    ensureOpenRouterModel: openrouter.ensureModel,
    setOpenRouterKey,
  };
}
