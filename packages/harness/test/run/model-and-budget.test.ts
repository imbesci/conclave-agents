import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { AGENTS } from "@conclave/agent-defs";
import { describe, expect, it } from "vitest";
import { createConclaveModels, runHarness } from "../../src/index.ts";
import { core, deps } from "./setup.ts";

describe("runHarness", () => {
  it("supports per-run modelId and thinkingLevel overrides, catalog listing, and safe clamping", async () => {
    const { listAvailableModels } = await import("../../src/models/pool.ts");
    const { resolveEffectiveModelsCatalog } = await import("../../src/models/catalog.ts");

    const orCat = listAvailableModels("openrouter", "custom-lab/my-default");
    expect(orCat.provider).toBe("openrouter");
    expect(orCat.default_model).toBe("custom-lab/my-default");
    expect(orCat.models[0]!.id).toBe("custom-lab/my-default");
    expect(
      orCat.models.some((m) => m.id === "anthropic/claude-opus-4.6" && m.thinking_levels.includes("max")),
    ).toBe(true);
    expect(orCat.models.some((m) => m.id === "openai/gpt-4.1" && !m.reasoning)).toBe(true);

    const brCat = listAvailableModels("bedrock");
    expect(brCat.provider).toBe("bedrock");
    expect(brCat.models.some((m) => m.id === "us.anthropic.claude-sonnet-4-5-20250929-v1:0")).toBe(true);

    const scCat = resolveEffectiveModelsCatalog({ model_provider: "scripted" });
    expect(scCat.provider).toBe("scripted");

    const { createServer } = await import("node:http");
    const seenPayloads: Record<string, unknown>[] = [];
    const mockOr = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      const payload = JSON.parse(Buffer.concat(chunks).toString()) as Record<string, unknown>;
      seenPayloads.push(payload);
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
      res.write(
        `data: ${JSON.stringify({
          id: "chatcmpl-think",
          object: "chat.completion.chunk",
          created: Math.floor(Date.now() / 1000),
          model: payload.model,
          choices: [{ index: 0, delta: { role: "assistant", content: "Override ok." }, finish_reason: null }],
        })}\n\n`,
      );
      res.write(
        `data: ${JSON.stringify({
          id: "chatcmpl-think",
          object: "chat.completion.chunk",
          created: Math.floor(Date.now() / 1000),
          model: payload.model,
          choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
          usage: { prompt_tokens: 5, completion_tokens: 3, total_tokens: 8 },
        })}\n\n`,
      );
      res.write("data: [DONE]\n\n");
      res.end();
    });
    await new Promise<void>((r) => mockOr.listen(0, "127.0.0.1", r));
    const addr = mockOr.address();
    const port = typeof addr === "object" && addr ? addr.port : 0;
    const prevBase = process.env.OPENROUTER_BASE_URL;
    process.env.OPENROUTER_BASE_URL = `http://127.0.0.1:${port}/api/v1`;
    core.providerSecrets.set("openrouter", "sk-or-v1-override-test");
    core.runtimeConfigOverride = {
      model_provider: "openrouter",
      lead_model: "anthropic/claude-sonnet-4.5",
      openrouter_secret_stored: true,
    };
    try {
      const liveModels = createConclaveModels("scripted");
      const t1 = core.root("researcher");
      const out1 = await runHarness(
        {
          rootTaskId: t1.task_id,
          prompt: "Think carefully",
          workflowId: "wf-or-override-1",
          modelId: "custom-lab/reasoning-v2",
          thinkingLevel: "high",
        },
        deps(liveModels),
      );
      expect(out1).toMatchObject({ kind: "done", text: "Override ok." });
      expect(seenPayloads[0]?.model).toBe("custom-lab/reasoning-v2");
      expect(seenPayloads[0]?.reasoning || seenPayloads[0]?.reasoning_effort).toBeTruthy();

      const t2 = core.root("researcher");
      const out2 = await runHarness(
        {
          rootTaskId: t2.task_id,
          prompt: "Quick answer",
          workflowId: "wf-or-override-2",
          modelId: "openai/gpt-4.1",
          thinkingLevel: "high",
        },
        deps(liveModels),
      );
      expect(out2).toMatchObject({ kind: "done", text: "Override ok." });
      expect(seenPayloads[1]?.model).toBe("openai/gpt-4.1");
      expect(seenPayloads[1]?.reasoning).toBeUndefined();
      expect(seenPayloads[1]?.reasoning_effort).toBeUndefined();

      const t3 = core.root("researcher");
      const out3 = await runHarness(
        {
          rootTaskId: t3.task_id,
          prompt: "Bad model",
          workflowId: "wf-or-override-3",
          modelId: "bad model id",
        },
        deps(liveModels),
      );
      expect(out3.kind).toBe("failed");
      expect(seenPayloads.length).toBe(2);
    } finally {
      core.runtimeConfigOverride = {};
      core.providerSecrets.delete("openrouter");
      if (prevBase === undefined) delete process.env.OPENROUTER_BASE_URL;
      else process.env.OPENROUTER_BASE_URL = prevBase;
      mockOr.close();
    }
  });

  it("upgrades reviewer/analyst/researcher tool definitions and filters built-in tools by task.scope", async () => {
    const { AGENTS } = await import("@conclave/agent-defs");
    expect(AGENTS.reviewer.tools).toEqual(
      expect.arrayContaining([
        "room_files.search",
        "room_files.read",
        "artifacts.read",
        "store1.aggregate",
        "skills.load",
      ]),
    );
    expect(AGENTS.analyst.tools).toEqual(
      expect.arrayContaining(["room_files.search", "room_files.read", "skills.load"]),
    );
    expect(AGENTS.researcher.tools).toContain("store1.aggregate");

    const d = deps();
    const task = core.root("analyst");
    task.scope = ["store1.search"];
    d.models.faux!.setResponses([
      fauxAssistantMessage(
        [
          fauxToolCall("artifacts__create", {
            title: "Forbidden Chart",
            render_mode: "chart",
            content: "{}",
          }),
        ],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage([fauxText("Tool unavailable as expected.")]),
    ]);
    const beforeArtifacts = core.artifacts.size;
    const out = await runHarness(
      { rootTaskId: task.task_id, prompt: "Make chart", workflowId: "wf-scope-filter" },
      d,
    );
    expect(out).toMatchObject({ kind: "done", text: "Tool unavailable as expected." });
    expect(core.artifacts.size).toBe(beforeArtifacts);
  });

  it("enforces division token_budget_per_task and supports follow_up steer mode", async () => {
    {
      const d = deps();
      const bigUsageMsg = fauxAssistantMessage([fauxToolCall("store1__search", { query: "Northwind" })], {
        stopReason: "toolUse",
      });
      bigUsageMsg.usage = {
        input: 40,
        output: 20,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 60,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.001 },
      };
      d.models.faux!.setResponses([
        bigUsageMsg,
        fauxAssistantMessage([fauxText("Should be aborted by budget.")]),
      ]);
      const task = core.root("researcher", "div-budget-test");
      task.token_budget = 5;
      const out = await runHarness(
        { rootTaskId: task.task_id, prompt: "Heavy run", workflowId: "wf-budget" },
        d,
      );
      expect(out.kind).toBe("failed");
      if (out.kind === "failed") {
        expect(out.reason.toLowerCase()).toContain("limit of 5 tokens per task");
        expect(out.usage?.counted_tokens).toBeGreaterThanOrEqual(5);
        expect(out.usage?.budget_exceeded).toBe(true);
        expect(out.usage?.token_budget).toBe(5);
      }
    }

    const d2 = deps();
    d2.models.faux!.setResponses([
      fauxAssistantMessage([fauxToolCall("store1__search", { query: "Northwind" })], {
        stopReason: "toolUse",
      }),
      fauxAssistantMessage([fauxText("Initial answer.")]),
      fauxAssistantMessage([fauxText("Followed up as requested.")]),
    ]);
    const task2 = core.root("researcher");
    await d2.state.addSteer({
      steerId: "st_fu_1",
      rootTaskId: task2.task_id,
      author: "ana",
      text: "Now add a 1-line summary",
      mode: "follow_up",
    });
    const out2 = await runHarness(
      {
        rootTaskId: task2.task_id,
        prompt: "Check Northwind",
        workflowId: "wf-followup",
        steers: [
          {
            steerId: "st_fu_1",
            author: "ana",
            text: "Now add a 1-line summary",
            mode: "follow_up",
          },
        ],
      },
      d2,
    );
    expect(out2.kind).toBe("done");
    const recordedSteers = await d2.state.listSteers(task2.task_id);
    expect(recordedSteers.some((s) => s.steerId === "st_fu_1" && s.applied)).toBe(true);
  });

  it("tells the root model when earlier thread messages cannot be read, without naming anyone or any topic", async () => {
    core.historyTurns = [];
    core.historyEarlierHidden = true;
    try {
      const d = deps();
      let capturedSystem = "";
      d.models.faux!.setResponses([
        (ctx) => {
          capturedSystem = JSON.stringify(ctx.messages);
          return fauxAssistantMessage([fauxText("Could you share the earlier details from this thread?")]);
        },
      ]);
      const t = core.root("lead");
      const out = await runHarness(
        { rootTaskId: t.task_id, prompt: "Summarize this thread", workflowId: "wf-hist-hidden-1" },
        d,
      );
      expect(out).toMatchObject({ kind: "done" });
      expect(capturedSystem).toContain(
        "Earlier messages in this thread exist that you cannot read. Ask the user for any needed context from them instead of guessing.",
      );
      expect(capturedSystem).not.toContain("<conversation_history>");
      expect(capturedSystem.toLowerCase()).not.toContain("joined");
    } finally {
      core.historyEarlierHidden = false;
    }

    const d2 = deps();
    let normalSystem = "";
    d2.models.faux!.setResponses([
      (ctx) => {
        normalSystem = JSON.stringify(ctx.messages);
        return fauxAssistantMessage([fauxText("Ok")]);
      },
    ]);
    const t2 = core.root("lead");
    await runHarness({ rootTaskId: t2.task_id, prompt: "Hello", workflowId: "wf-hist-hidden-2" }, d2);
    expect(normalSystem).not.toContain("Earlier messages in this thread exist that you cannot read");
  });
});
