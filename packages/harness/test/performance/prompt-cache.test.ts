import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createModels } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxProvider, fauxText } from "@earendil-works/pi-ai/providers/faux";
import { afterEach, describe, expect, it } from "vitest";
import {
  CoreClient,
  McpBridge,
  MemoryState,
  reorderSystemSectionsForCache,
  runHarness,
  splitSystemPromptCacheBlocks,
  type ConclaveModels,
} from "../../src/index.ts";
import { FakeCore } from "../fakes/core.ts";

describe("prompt-cache prefix ordering, cache block splitting, and background thinking defaults", () => {
  const cleanups: (() => Promise<void> | void)[] = [];
  afterEach(async () => {
    while (cleanups.length) await cleanups.pop()?.();
  });

  it("places static guidelines/instructions BEFORE volatile Space/Requested by/files/pins/history and defaults checker/extractor/watcher to low thinking", async () => {
    const core = await new FakeCore().start();
    cleanups.push(() => core.stop());
    const harnessDir = mkdtempSync(join(tmpdir(), "conclave-prefix-"));
    cleanups.push(() => rmSync(harnessDir, { recursive: true, force: true }));

    core.roomFiles = [{ artifact_id: "art_1", name: "report.pdf", kind: "pdf", page_count: 5 }];
    core.memories = [{ memory_id: "mem_1", title: "Pin", body: "Important note", created_by: "ana" }];
    core.historyTurns = [
      {
        message_id: "m1",
        role: "user",
        author: "ana",
        author_name: "Ana",
        text: "Earlier question",
        created_at: "2026-01-01T00:00:00Z",
      },
    ];
    core.runtimeConfigOverride = {
      system_prompts: { lead: "STATIC_HOUSE_LEAD_RULES" },
    };

    const faux = fauxProvider({
      provider: "test-cache",
      models: [{ id: "m1", reasoning: true }],
    });
    const models = createModels();
    models.setProvider(faux.provider);
    const conclaveModels: ConclaveModels = {
      models,
      model: { provider: "test-cache", modelId: "m1" },
      specialistModel: { provider: "test-cache", modelId: "m1" },
      faux,
      liveSwitchable: false,
    };

    const captured: { systemText: string; reasoning?: string; cacheRetention?: string }[] = [];
    faux.setResponses(
      Array.from(
        { length: 10 },
        () =>
          ((ctx: { messages: any[] }, opts: any) => {
            const sysMsg = ctx.messages.find((m) => m.role === "system");
            const sections = sysMsg?.sections ?? {};
            const systemText = Object.values(sections).filter(Boolean).join("\n\n");
            captured.push({ systemText, reasoning: opts?.reasoning, cacheRetention: opts?.cacheRetention });
            return fauxAssistantMessage([fauxText("OK")]);
          }) as never,
      ),
    );

    const state = new MemoryState();
    const d = {
      core: new CoreClient({ sessionUrl: core.url, brokerUrl: core.url }),
      bridge: new McpBridge({}),
      models: conclaveModels,
      leases: state,
      parks: state,
      steps: state,
      steers: state,
      harnessDir,
    };

    const leadTask = core.root("lead", "space-alpha");
    await runHarness({ rootTaskId: leadTask.task_id, prompt: "Hi", workflowId: "wf-prefix-1" }, d);
    const leadSys = captured[0]!.systemText;
    const idxRole = leadSys.indexOf("Your role: lead.");
    const idxGuide = leadSys.indexOf("<workspace_guidelines>");
    const idxHouse = leadSys.indexOf("STATIC_HOUSE_LEAD_RULES");
    const idxSpace = leadSys.indexOf("Space: space-alpha. Requested by: ana.");
    const idxFiles = leadSys.indexOf("<uploaded_room_files>");
    const idxPins = leadSys.indexOf("<pinned_room_context>");
    const idxHistory = leadSys.indexOf("<conversation_history>");
    expect(idxRole).toBeGreaterThanOrEqual(0);
    expect(idxGuide).toBeGreaterThan(idxRole);
    expect(idxHouse).toBeGreaterThan(idxGuide);
    expect(idxSpace).toBeGreaterThan(idxHouse);
    expect(idxFiles).toBeGreaterThan(idxSpace);
    expect(idxPins).toBeGreaterThan(idxFiles);
    expect(idxHistory).toBeGreaterThan(idxPins);
    expect(captured[0]!.reasoning).toBe("medium");
    expect(captured[0]!.cacheRetention).toBe("long");

    for (const role of ["checker", "extractor", "watcher"] as const) {
      const t = core.root(role, "space-alpha");
      t.purpose = "verify";
      t.result_schema = { type: "object", properties: { ok: { type: "boolean" } } };
      faux.setResponses([
        ((ctx: { messages: any[] }, opts: any) => {
          const sysMsg = ctx.messages.find((m) => m.role === "system");
          captured.push({
            systemText: JSON.stringify(sysMsg),
            reasoning: opts?.reasoning,
            cacheRetention: opts?.cacheRetention,
          });
          return fauxAssistantMessage([fauxText('{"ok":true}')]);
        }) as never,
      ]);
      await runHarness({ rootTaskId: t.task_id, prompt: "Check", workflowId: `wf-${role}` }, d);
      expect(captured.at(-1)!.reasoning).toBe("low");
      expect(captured.at(-1)!.cacheRetention).toBe("short");
    }

    core.runtimeConfigOverride = { checker_thinking_level: "off" };
    d.core.clearCache();
    const prevCacheRetention = process.env.PI_CACHE_RETENTION;
    process.env.PI_CACHE_RETENTION = "long";
    try {
      const tOverride = core.root("checker", "space-alpha");
      tOverride.purpose = "verify";
      tOverride.result_schema = { type: "object", properties: { ok: { type: "boolean" } } };
      faux.setResponses([
        ((_ctx: unknown, opts: any) => {
          captured.push({ systemText: "", reasoning: opts?.reasoning, cacheRetention: opts?.cacheRetention });
          return fauxAssistantMessage([fauxText('{"ok":true}')]);
        }) as never,
      ]);
      await runHarness({ rootTaskId: tOverride.task_id, prompt: "Check", workflowId: "wf-checker-off" }, d);
      expect(captured.at(-1)!.reasoning).toBeUndefined();
      expect(captured.at(-1)!.cacheRetention).toBe("long");
    } finally {
      if (prevCacheRetention === undefined) delete process.env.PI_CACHE_RETENTION;
      else process.env.PI_CACHE_RETENTION = prevCacheRetention;
    }
  });

  it("splitSystemPromptCacheBlocks splits Bedrock and Anthropic system blocks at <conclave-room-context>", () => {
    const combined =
      "<conclave-context>\nYour role: lead.\n</conclave-context>\n\n<instructions>\nHouse rules\n</instructions>\n\n<conclave-room-context>\nSpace: sp_1. Requested by: ana.\n</conclave-room-context>";

    const bedrockIn = {
      modelId: "us.anthropic.claude-sonnet-4-5-20250929-v1:0",
      system: [{ text: combined }, { cachePoint: { type: "default", ttl: "1h" } }],
    };
    const bedrockOut = splitSystemPromptCacheBlocks(bedrockIn) as { system: any[] };
    expect(bedrockOut.system).toEqual([
      {
        text: "<conclave-context>\nYour role: lead.\n</conclave-context>\n\n<instructions>\nHouse rules\n</instructions>",
      },
      { cachePoint: { type: "default", ttl: "1h" } },
      { text: "<conclave-room-context>\nSpace: sp_1. Requested by: ana.\n</conclave-room-context>" },
      { cachePoint: { type: "default", ttl: "1h" } },
    ]);

    const anthropicIn = {
      model: "claude-sonnet-4-5",
      system: [{ type: "text", text: combined, cache_control: { type: "ephemeral", ttl: "1h" } }],
    };
    const anthropicOut = splitSystemPromptCacheBlocks(anthropicIn) as { system: any[] };
    expect(anthropicOut.system).toEqual([
      {
        type: "text",
        text: "<conclave-context>\nYour role: lead.\n</conclave-context>\n\n<instructions>\nHouse rules\n</instructions>",
        cache_control: { type: "ephemeral", ttl: "1h" },
      },
      {
        type: "text",
        text: "<conclave-room-context>\nSpace: sp_1. Requested by: ana.\n</conclave-room-context>",
        cache_control: { type: "ephemeral", ttl: "1h" },
      },
    ]);

    const reordered = reorderSystemSectionsForCache([
      {
        role: "system",
        content: "",
        sections: {
          "conclave-context": "STATIC",
          "conclave-room-context": "VOLATILE",
          instructions: "HOUSE",
        },
        timestamp: 0,
      } as any,
    ]);
    expect(reordered.changed).toBe(true);
    expect(Object.keys((reordered.messages[0] as any).sections)).toEqual([
      "conclave-context",
      "instructions",
      "conclave-room-context",
    ]);
  });
});
