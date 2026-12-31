import { fauxAssistantMessage, fauxText } from "@earendil-works/pi-ai/providers/faux";
import { describe, expect, it } from "vitest";
import { createConclaveModels, runHarness } from "../../src/index.ts";
import { core, deps } from "./setup.ts";

describe("runHarness", () => {
  it("supports OpenRouter arbitrary model IDs, live runtime provider switching, and fails clearly without an API key", async () => {
    const { createServer } = await import("node:http");
    let capturedAuth = "";
    let capturedModel = "";
    const mockOpenRouter = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      const payload = JSON.parse(Buffer.concat(chunks).toString()) as { model?: string };
      capturedAuth = req.headers.authorization ?? "";
      capturedModel = payload.model ?? "";
      res.writeHead(200, {
        "content-type": "text/event-stream",
        "cache-control": "no-cache",
      });
      const chunk1 = {
        id: "chatcmpl-test",
        object: "chat.completion.chunk",
        created: Math.floor(Date.now() / 1000),
        model: capturedModel,
        choices: [
          {
            index: 0,
            delta: { role: "assistant", content: "OpenRouter live answer for custom model." },
            finish_reason: null,
          },
        ],
      };
      const chunk2 = {
        id: "chatcmpl-test",
        object: "chat.completion.chunk",
        created: Math.floor(Date.now() / 1000),
        model: capturedModel,
        choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
        usage: { prompt_tokens: 10, completion_tokens: 8, total_tokens: 18 },
      };
      res.write(`data: ${JSON.stringify(chunk1)}\n\n`);
      res.write(`data: ${JSON.stringify(chunk2)}\n\n`);
      res.write("data: [DONE]\n\n");
      res.end();
    });
    await new Promise<void>((r) => mockOpenRouter.listen(0, "127.0.0.1", r));
    const addr = mockOpenRouter.address();
    const port = typeof addr === "object" && addr ? addr.port : 0;
    const prevBase = process.env.OPENROUTER_BASE_URL;
    const prevKey = process.env.OPENROUTER_API_KEY;
    process.env.OPENROUTER_BASE_URL = `http://127.0.0.1:${port}/api/v1`;
    delete process.env.OPENROUTER_API_KEY;

    try {
      const liveModels = createConclaveModels("scripted");
      expect(liveModels.ensureOpenRouterModel?.("custom-lab/unlisted-model-99")?.id).toBe(
        "custom-lab/unlisted-model-99",
      );
      expect(liveModels.ensureOpenRouterModel?.("bad model with spaces")).toBeUndefined();

      core.runtimeConfigOverride = {
        model_provider: "openrouter",
        lead_model: "custom-lab/brand-new-model-v9",
        openrouter_secret_stored: false,
      };
      const d1 = deps(liveModels);
      const t1 = core.root("researcher");
      const missingOut = await runHarness(
        { rootTaskId: t1.task_id, prompt: "Hello OpenRouter", workflowId: "wf-or-nokey" },
        d1,
      );
      expect(missingOut.kind).toBe("failed");
      if (missingOut.kind === "failed") {
        expect(missingOut.reason).toContain("OpenRouter API key");
      }

      core.providerSecrets.set("openrouter", "sk-or-v1-live-test-key-9999");
      core.runtimeConfigOverride = {
        model_provider: "openrouter",
        lead_model: "custom-lab/brand-new-model-v9",
        openrouter_secret_stored: true,
      };
      const d2 = deps(liveModels);
      const t2 = core.root("researcher");
      const liveOut = await runHarness(
        { rootTaskId: t2.task_id, prompt: "Hello OpenRouter", workflowId: "wf-or-live" },
        d2,
      );
      expect(liveOut).toMatchObject({
        kind: "done",
        text: "OpenRouter live answer for custom model.",
      });
      expect(capturedAuth).toBe("Bearer sk-or-v1-live-test-key-9999");
      expect(capturedModel).toBe("custom-lab/brand-new-model-v9");

      core.providerSecrets.delete("openrouter");
      core.runtimeConfigOverride = {
        model_provider: "openrouter",
        lead_model: "custom-lab/brand-new-model-v9",
        openrouter_secret_stored: false,
      };
      const d3 = deps(liveModels);
      const t3 = core.root("researcher");
      const clearedOut = await runHarness(
        { rootTaskId: t3.task_id, prompt: "After clear", workflowId: "wf-or-cleared" },
        d3,
      );
      expect(clearedOut.kind).toBe("failed");

      process.env.OPENROUTER_API_KEY = "sk-or-v1-env-fallback-should-not-fire";
      process.env.CONCLAVE_MODEL_ID = "openai/gpt-4o";
      const envModels = createConclaveModels("openrouter");
      const brokenCore = Object.create(d1.core) as typeof d1.core;
      brokenCore.runtimeConfig = async () => undefined;
      const t4 = core.root("researcher");
      capturedModel = "";
      const h4Out = await runHarness(
        { rootTaskId: t4.task_id, prompt: "Should fail closed", workflowId: "wf-h4-failclosed" },
        { ...deps(envModels), core: brokenCore },
      );
      expect(h4Out.kind).toBe("failed");
      expect(capturedModel).toBe("");

      core.runtimeConfigOverride = {
        model_provider: "",
        lead_model: "us.anthropic.claude-sonnet-4-5-20250929-v1:0",
        openrouter_secret_stored: false,
      };
      const t5 = core.root("researcher");
      const h5Out = await runHarness(
        { rootTaskId: t5.task_id, prompt: "Env OpenRouter check", workflowId: "wf-h5-readme" },
        deps(envModels),
      );
      expect(h5Out.kind).toBe("done");
      expect(capturedModel).toBe("openai/gpt-4o");
      expect(capturedAuth).toBe("Bearer sk-or-v1-env-fallback-should-not-fire");

      const prevSpecId = process.env.CONCLAVE_SPECIALIST_MODEL_ID;
      process.env.CONCLAVE_MODEL_ID = "us.anthropic.claude-sonnet-4-5-20250929-v1:0";
      process.env.CONCLAVE_SPECIALIST_MODEL_ID = "us.anthropic.claude-haiku-4-5-20251001-v1:0";
      try {
        const bedrockModels = createConclaveModels("bedrock");
        expect(bedrockModels.forRole?.("lead").modelId).toBe("us.anthropic.claude-sonnet-4-5-20250929-v1:0");
        expect(bedrockModels.forRole?.("researcher").modelId).toBe(
          "us.anthropic.claude-haiku-4-5-20251001-v1:0",
        );
        let capturedBedrockModelId = "";
        const { fauxProvider } = await import("@earendil-works/pi-ai/providers/faux");
        const { createModels } = await import("@earendil-works/pi-ai/models");
        const fp = fauxProvider({
          provider: "amazon-bedrock",
          models: [
            { id: "us.anthropic.claude-sonnet-4-5-20250929-v1:0", contextWindow: 200_000, maxTokens: 8192 },
            { id: "us.anthropic.claude-haiku-4-5-20251001-v1:0", contextWindow: 200_000, maxTokens: 8192 },
          ],
        });
        fp.setResponses([() => fauxAssistantMessage([fauxText("Bedrock specialist ok")])]);
        const fauxBedrockRegistry = createModels();
        fauxBedrockRegistry.setProvider({
          ...fp.provider,
          stream: (model, ctx, opts) => {
            capturedBedrockModelId = model.id;
            return fp.provider.stream(model, ctx, opts);
          },
          streamSimple: (model, ctx, opts) => {
            capturedBedrockModelId = model.id;
            return fp.provider.streamSimple(model, ctx, opts);
          },
        });
        const instrumentedBedrock: typeof bedrockModels = {
          ...bedrockModels,
          models: fauxBedrockRegistry,
          forActivation: () => ({
            ...bedrockModels,
            models: fauxBedrockRegistry,
          }),
        };
        core.runtimeConfigOverride = {
          model_provider: "",
          lead_model: "us.anthropic.claude-sonnet-4-5-20250929-v1:0",
          specialist_model: "",
          openrouter_secret_stored: false,
        };
        const t6 = core.root("researcher");
        const m3Out = await runHarness(
          { rootTaskId: t6.task_id, prompt: "Bedrock specialist check", workflowId: "wf-m3-bedrock-spec" },
          deps(instrumentedBedrock),
        );
        expect(m3Out.kind).toBe("done");
        expect(capturedBedrockModelId).toBe("us.anthropic.claude-haiku-4-5-20251001-v1:0");
      } finally {
        if (prevSpecId === undefined) delete process.env.CONCLAVE_SPECIALIST_MODEL_ID;
        else process.env.CONCLAVE_SPECIALIST_MODEL_ID = prevSpecId;
      }
    } finally {
      core.runtimeConfigOverride = {};
      core.providerSecrets.delete("openrouter");
      delete process.env.CONCLAVE_MODEL_ID;
      if (prevBase === undefined) delete process.env.OPENROUTER_BASE_URL;
      else process.env.OPENROUTER_BASE_URL = prevBase;
      if (prevKey === undefined) delete process.env.OPENROUTER_API_KEY;
      else process.env.OPENROUTER_API_KEY = prevKey;
      mockOpenRouter.close();
    }
  });
});
