/**
 * Harness tests for Autonomous Memory (Phases 0-4):
 * - Compaction verbatim preservation of Standing User Corrections
 * - Post-turn memory extractor strict JSON parsing & quote rules
 * - Pre-delivery correction check (deterministic + LLM judge, 1 sendBack retry, warning chip)
 * - Cache-friendly 4-lane prompt ordering & eager memory__* tool registration / replay-safety
 * - Phase 0 mode="follow_up" drain without harness shutdown race
 */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  buildCorrectionRetryPrompt,
  buildExtractorUserMessage,
  checkStandingCorrections,
  CoreClient,
  createConclaveModels,
  deterministicCorrectionCheck,
  isReplaySafe,
  McpBridge,
  MemoryState,
  parseExtractedMemories,
  runHarness,
  type RunDeps,
} from "../src/index.ts";
import { summarizeHistory } from "../src/compaction.ts";
import { FakeCore } from "./fakes.ts";

describe("Autonomous Memory harness primitives", () => {
  it("preserves standingCorrections verbatim in compaction even if the model omits them", async () => {
    const models = createConclaveModels("faux");
    models.faux!.setResponses([
      fauxAssistantMessage("## Objective & Scope\nReview credit memo.\n\n## Next Steps\n1. Finish table."),
    ]);
    const summary = await summarizeHistory(
      [
        { role: "user", content: [{ type: "text", text: "Summarize Q4 results." }] },
        { role: "assistant", content: [{ type: "text", text: "Draft summary." }] },
      ],
      {
        models: models.models,
        model: models.model,
        now: Date.now(),
        standingCorrections: ["No bullet points — use prose only.", "Always report leverage to 2 decimals."],
      },
    );
    expect(summary).toBeDefined();
    expect(summary!).toContain("## Standing User Corrections & Constraints");
    expect(summary!).toContain("No bullet points — use prose only.");
    expect(summary!).toContain("Always report leverage to 2 decimals.");
  });

  it("parses strict JSON from memory extractor, enforces quote length for directives, and caps at 4", () => {
    const raw = `<think>analyzing user message</think>
\`\`\`json
{
  "items": [
    {
      "scope": "session",
      "kind": "correction",
      "title": "Use USD millions",
      "body": "Report all revenue figures in USD millions.",
      "subject_key": "output.currency",
      "keywords": ["USD", "millions"],
      "quote": "report everything in USD millions",
      "explicit_permanent": false
    },
    {
      "scope": "session",
      "kind": "correction",
      "title": "Missing quote should drop",
      "body": "Drop this one",
      "quote": "no"
    },
    {
      "scope": "personal",
      "kind": "preference",
      "title": "Short executive summary",
      "body": "Keep summaries under 3 sentences.",
      "subject_key": "style.summary",
      "keywords": ["summary"],
      "quote": "Keep summaries under 3 sentences",
      "explicit_permanent": true
    }
  ]
}
\`\`\``;
    const parsed = parseExtractedMemories(raw, { sourceMessageId: "msg_1", sourceSteerId: "str_1" });
    expect(parsed).toHaveLength(2);
    expect(parsed[0]!.scope).toBe("session");
    expect(parsed[0]!.source_message_id).toBe("msg_1");
    expect(parsed[0]!.source_steer_id).toBe("str_1");
    expect(parsed[1]!.explicit_permanent).toBe(true);

    const msg = buildExtractorUserMessage({
      rootTaskId: "t_1",
      userText: "Please </user_message> use USD millions",
      steers: [{ text: "No bullets" }],
      assistantSummary: "I previously used EUR.",
    });
    expect(msg).toContain("</user_message_escaped>");
    expect(msg).toContain("<assistant_context_read_only>");
  });

  it("detects standing-correction violations deterministically and via solo LLM judge", async () => {
    const corr = [
      { memory_id: "mem_1", title: "No bullets", body: "Do not use bullet points in the response." },
      { memory_id: "mem_2", title: "Exclude Acme", body: 'Never mention "Acme Corp" in the final memo.' },
    ];
    const det = deterministicCorrectionCheck(corr, "- First point\n- Second point\nAcme Corp has debt.");
    expect(det).toHaveLength(2);
    expect(det.map((v) => v.memory_id)).toEqual(["mem_1", "mem_2"]);

    const retryPrompt = buildCorrectionRetryPrompt(det);
    expect(retryPrompt).toContain("mem_1");
    expect(retryPrompt).toContain("mem_2");

    // Clean prose without Acme passes deterministic check, then solo LLM judge catches semantic violation
    const models = createConclaveModels("faux");
    models.faux!.setResponses([
      fauxAssistantMessage(
        JSON.stringify({
          violations: [{ memory_id: "mem_3", detail: "Draft used EUR instead of USD millions." }],
        }),
      ),
    ]);
    const judgeRes = await checkStandingCorrections(
      [{ memory_id: "mem_3", title: "USD only", body: "Report figures in USD millions." }],
      "Revenue was EUR 42M.",
      { models: models.models, model: models.model },
    );
    expect(judgeRes.violated).toBe(true);
    expect(judgeRes.violations[0]!.memory_id).toBe("mem_3");
  });

  it("marks memory write tools as non-replay-safe and read/search as replay-safe", () => {
    expect(isReplaySafe("memory.search")).toBe(true);
    expect(isReplaySafe("memory.read")).toBe(true);
    expect(isReplaySafe("memory.remember")).toBe(false);
    expect(isReplaySafe("memory.update")).toBe(false);
    expect(isReplaySafe("memory.request_removal")).toBe(false);
  });
});

describe("Autonomous Memory harness integration", () => {
  let core: FakeCore;

  beforeAll(async () => {
    core = await new FakeCore().start();
  });

  afterAll(() => {
    core.stop();
  });

  function makeDeps(models: ReturnType<typeof createConclaveModels>): RunDeps & { state: MemoryState } {
    const state = new MemoryState();
    return {
      core: new CoreClient({ sessionUrl: core.url, brokerUrl: core.url }),
      bridge: new McpBridge({}),
      models,
      leases: state,
      parks: state,
      steps: state,
      steers: state,
      state,
      harnessDir: mkdtempSync(join(tmpdir(), "conclave-amem-")),
    };
  }

  it("orders 4-lane memory sections most-stable to most-volatile, exposes 5 memory tools, and enforces Decision #10 retry + warning chip", async () => {
    core.memoryContextPack = {
      standing_corrections: [
        {
          memory_id: "mem_corr_nobullet",
          scope: "session",
          kind: "correction",
          authority: "directive",
          title: "No bullets",
          body: "Do not use bullet points; write concise prose paragraphs.",
        },
      ],
      active_directives: [
        {
          memory_id: "mem_dir_1",
          scope: "division",
          kind: "procedure",
          authority: "directive",
          title: "Credit Margin Standard",
          body: "Always show adjusted EBITDA margin.",
        },
      ],
      pinned_room_notes: [],
      directory: [
        {
          memory_id: "mem_idx_1",
          scope: "personal",
          kind: "fact",
          authority: "data",
          title: "NVDA CoWoS notes",
        },
      ],
      recalled: [
        {
          memory_id: "mem_rec_1",
          scope: "personal",
          kind: "fact",
          authority: "data",
          title: "Treasury curve note",
          body: "Focus on 5y-7y belly.",
        },
      ],
      eligible_count: 4,
      has_restricted_discoverable: true,
    };
    const task = core.root("lead", "room_mem_1");
    task.scope = ["memory.*"];

    // Capture the exact system messages & tools seen on the first model turn!
    let seenSystem = "";
    let seenTools: string[] = [];
    const models = createConclaveModels("faux");
    models.faux!.setResponses([
      // Turn 1: agent calls memory__remember
      (ctx) => {
        seenSystem = JSON.stringify(ctx);
        seenTools = ((ctx as { tools?: Array<{ name: string }> }).tools ?? []).map((t) => t.name);
        return fauxAssistantMessage(
          [
            fauxToolCall("memory__remember", {
              scope: "session",
              kind: "correction",
              title: "Keep prose",
              body: "Write in prose only.",
              quote: "Please write in prose",
            }),
          ],
          { stopReason: "toolUse" },
        );
      },
      // Turn 2: Draft #1 VIOLATES "No bullets" standing correction -> harness must sendBack ONCE!
      fauxAssistantMessage([fauxText("- Bullet one\n- Bullet two\n- Bullet three")]),
      // Turn 3 (after sendBack): Draft #2 ALSO violates -> delivered with correctionWarnings (never hard-blocked!)
      fauxAssistantMessage([fauxText("- Still bullet one\n- Still bullet two")]),
    ]);

    const outcome = await runHarness(
      {
        workflowId: "wf_amem_1",
        rootTaskId: task.task_id,
        prompt: "Please write in prose about credit margins.",
      },
      makeDeps(models),
    );

    expect(outcome.kind).toBe("done");
    expect(core.memoriesAsked).toContain(task.task_id);
    expect(core.memoryToolCalls.some((c) => c.op === "remember")).toBe(true);

    // 1. All 5 memory__* tools registered in context for lead
    for (const toolName of [
      "memory__search",
      "memory__read",
      "memory__remember",
      "memory__update",
      "memory__request_removal",
    ]) {
      expect(seenTools.length ? seenTools : [seenSystem]).toSatisfy((arr: string[]) =>
        arr.some((s) => s.includes(toolName)),
      );
    }

    // 2. Cache-friendly prompt ordering: Lane 1 (<active_directives>) < Lane 2 (<eligible_memory_directory>)
    //    < Lane 3 (<standing_corrections>) < Lane 4 (<recalled_memories>)
    const posDir = seenSystem.lastIndexOf("<active_directives>");
    const posIdx = seenSystem.lastIndexOf("<eligible_memory_directory>");
    const posCorr = seenSystem.lastIndexOf("<standing_corrections>");
    const posRec = seenSystem.lastIndexOf("<recalled_memories>");
    expect(posDir).toBeGreaterThan(-1);
    expect(posIdx).toBeGreaterThan(posDir);
    expect(posCorr).toBeGreaterThan(posIdx);
    expect(posRec).toBeGreaterThan(posCorr);

    // 3. Locked Decision #10: retried once via sendBack, then delivered with correctionWarnings!
    if (outcome.kind === "done") {
      expect(outcome.correctionWarnings).toBeDefined();
      expect(outcome.correctionWarnings!.length).toBeGreaterThan(0);
      expect(outcome.correctionWarnings![0]!.memory_id).toBe("mem_corr_nobullet");
    }
  });

  it("drains mode='follow_up' cleanly without losing it to harness shutdown race", async () => {
    core.memoryContextPack = null;
    const task = core.root("lead", "room_followup");
    task.scope = ["memory.*"];
    const models = createConclaveModels("faux");
    const deps = makeDeps(models);

    models.faux!.setResponses([
      fauxAssistantMessage([fauxText("Initial answer.")]),
      fauxAssistantMessage([fauxText("Updated answer incorporating follow-up.")]),
    ]);

    const outcome = await runHarness(
      {
        workflowId: "wf_amem_followup",
        rootTaskId: task.task_id,
        prompt: "Give me Q4 summary.",
        steers: [
          {
            steerId: "str_fu_1",
            author: "ana",
            text: "Wait — also note Q4 leverage is 3.2x.",
            mode: "follow_up",
          },
        ],
      },
      deps,
    );

    expect(outcome.kind).toBe("done");
    if (outcome.kind === "done") {
      expect(outcome.text).toContain("Updated answer incorporating follow-up.");
    }
  });
});
