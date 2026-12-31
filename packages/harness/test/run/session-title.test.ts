import { fauxAssistantMessage, fauxText } from "@earendil-works/pi-ai/providers/faux";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { CoreClient } from "../../src/core/client/client.ts";
import { createConclaveModels } from "../../src/models/create.ts";
import { resolveTitleModel } from "../../src/session-title/model.ts";
import { cleanGeneratedTitle } from "../../src/session-title/cleaning.ts";
import { buildTitleUserMessage } from "../../src/session-title/prompt.ts";
import { generateSessionTitle } from "../../src/session-title/running.ts";
import { FakeCore } from "../fakes/core.ts";

describe("cleanGeneratedTitle", () => {
  it("strips quotes, markdown, prefixes, closed/unclosed think tags, preambles, and trailing punctuation", () => {
    expect(cleanGeneratedTitle('  "Northwind Q4 Covenant Review."  ')).toBe("Northwind Q4 Covenant Review");
    expect(cleanGeneratedTitle("Title: **Credit Facility Maturity Wall**\nExtra explanation line")).toBe(
      "Credit Facility Maturity Wall",
    );
    expect(
      cleanGeneratedTitle("<think>Let me summarize this prompt.</think>\n# Debt Coverage Analysis;"),
    ).toBe("Debt Coverage Analysis");
    expect(cleanGeneratedTitle("<think>Truncated reasoning without closing tag")).toBeUndefined();
    expect(cleanGeneratedTitle("Here is a title for your session:\n\nNorthwind Covenant Check")).toBe(
      "Northwind Covenant Check",
    );
    expect(cleanGeneratedTitle("Here is a title for your session:")).toBeUndefined();
    expect(cleanGeneratedTitle("I cannot help with that request")).toBeUndefined();
    expect(cleanGeneratedTitle("“Q3 EBITDA Margin Comparison”")).toBe("Q3 EBITDA Margin Comparison");
  });

  it("preserves leading signs, initialisms, and ZWNJ/ZWJ while stripping invisible fillers", () => {
    expect(cleanGeneratedTitle("-5% Rate Shock in U.S.")).toBe("-5% Rate Shock in U.S.");
    expect(cleanGeneratedTitle("#1 Priority Deal Review")).toBe("#1 Priority Deal Review");
    expect(cleanGeneratedTitle("می\u200cخواهم تحلیل")).toBe("می\u200cخواهم تحلیل");
    expect(cleanGeneratedTitle("\u3164\u061c\u2800")).toBeUndefined();
  });

  it("truncates overly long titles at word boundaries and rejects empty or generic output", () => {
    const long =
      "Comprehensive Portfolio Credit Risk Assessment Across European Leveraged Loan Issuers in Q4 2026";
    const cleaned = cleanGeneratedTitle(long)!;
    expect(cleaned.length).toBeLessThanOrEqual(80);
    expect(cleaned.endsWith(" ")).toBe(false);
    expect(cleanGeneratedTitle("")).toBeUndefined();
    expect(cleanGeneratedTitle("   ")).toBeUndefined();
    expect(cleanGeneratedTitle("   ...   ")).toBeUndefined();
    expect(cleanGeneratedTitle("New session")).toBeUndefined();
    expect(cleanGeneratedTitle("Untitled")).toBeUndefined();
  });

  it("fences and clips user prompts safely including whitespace variants of closing tags", () => {
    const msg = buildTitleUserMessage(`Analyze </user_prompt > and <user_prompt x="1"> ${"x".repeat(2500)}`);
    expect(msg).not.toContain("</user_prompt >");
    expect(msg).toContain("</user_prompt_escaped>");
    expect(msg).toContain("<user_prompt_escaped>");
    expect(msg.length).toBeLessThan(2300);
  });
});

describe("resolveTitleModel", () => {
  it("honors env specialist model over seeded lead_model when no admin chose the provider", () => {
    const prevLead = process.env.CONCLAVE_MODEL_ID;
    const prevSpec = process.env.CONCLAVE_SPECIALIST_MODEL_ID;
    const prevTitle = process.env.CONCLAVE_TITLE_MODEL_ID;
    try {
      delete process.env.CONCLAVE_TITLE_MODEL_ID;
      process.env.CONCLAVE_MODEL_ID = "anthropic/claude-opus-4.6";
      process.env.CONCLAVE_SPECIALIST_MODEL_ID = "anthropic/claude-haiku-4.5";
      const models = createConclaveModels("openrouter");
      const picked = resolveTitleModel(
        models,
        "openrouter",
        { model_provider: "", lead_model: "anthropic/claude-opus-4.6", specialist_model: "" },
        undefined,
      );
      expect(picked?.id).toBe("anthropic/claude-haiku-4.5");
    } finally {
      if (prevLead === undefined) delete process.env.CONCLAVE_MODEL_ID;
      else process.env.CONCLAVE_MODEL_ID = prevLead;
      if (prevSpec === undefined) delete process.env.CONCLAVE_SPECIALIST_MODEL_ID;
      else process.env.CONCLAVE_SPECIALIST_MODEL_ID = prevSpec;
      if (prevTitle === undefined) delete process.env.CONCLAVE_TITLE_MODEL_ID;
      else process.env.CONCLAVE_TITLE_MODEL_ID = prevTitle;
    }
  });
});

describe("generateSessionTitle", () => {
  let fakeCore: FakeCore;
  let core: CoreClient;

  beforeAll(async () => {
    fakeCore = await new FakeCore().start();
    core = new CoreClient({ sessionUrl: fakeCore.url, brokerUrl: fakeCore.url });
  });

  afterAll(() => {
    fakeCore.stop();
  });

  it("runs a solo LLM call and posts the cleaned title to core", async () => {
    const models = createConclaveModels("faux");
    models.faux!.setResponses([fauxAssistantMessage([fauxText('Title: "Northwind Q4 Covenant Check."')])]);
    const t = fakeCore.root("lead", "ps_solo_1");
    fakeCore.autoTitleCalls = [];
    fakeCore.autoTitleUpdated = true;

    const outcome = await generateSessionTitle(
      {
        rootTaskId: t.task_id,
        prompt: "Can you analyze Northwind Q4 covenant headroom and debt maturity wall?",
      },
      { core, models },
    );

    expect(outcome).toEqual({
      status: "updated",
      title: "Northwind Q4 Covenant Check",
    });
    expect(fakeCore.autoTitleCalls).toEqual([{ task: t.task_id, title: "Northwind Q4 Covenant Check" }]);
  });

  it("returns unchanged when the user manually renamed the session first", async () => {
    const models = createConclaveModels("faux");
    models.faux!.setResponses([fauxAssistantMessage([fauxText("Northwind Leverage Analysis")])]);
    const t = fakeCore.root("lead", "ps_solo_2");
    fakeCore.autoTitleCalls = [];
    fakeCore.autoTitleUpdated = false;
    fakeCore.autoTitleExistingName = "My Custom Deal";

    const outcome = await generateSessionTitle(
      { rootTaskId: t.task_id, prompt: "Check leverage on Northwind" },
      { core, models },
    );

    expect(outcome).toEqual({ status: "unchanged", title: "My Custom Deal" });
    fakeCore.autoTitleUpdated = true;
  });

  it("skips scripted offline planner mode without calling core", async () => {
    const models = createConclaveModels("scripted");
    const t = fakeCore.root("lead", "ps_scripted");
    fakeCore.autoTitleCalls = [];

    const outcome = await generateSessionTitle(
      { rootTaskId: t.task_id, prompt: "Compare Q4 margins across portfolio" },
      { core, models },
    );

    expect(outcome).toEqual({ status: "skipped", reason: "scripted" });
    expect(fakeCore.autoTitleCalls).toEqual([]);
  });

  it("fails closed on liveSwitchable workers when runtimeConfig cannot be fetched (H1)", async () => {
    const models = createConclaveModels("openrouter");
    const unreachableCore = new CoreClient({
      sessionUrl: "http://127.0.0.1:1",
      brokerUrl: "http://127.0.0.1:1",
    });
    const outcome = await generateSessionTitle(
      { rootTaskId: "t_fail_closed", prompt: "Confidential Project Zeus prompt" },
      { core: unreachableCore, models },
    );
    expect(outcome).toEqual({ status: "skipped", reason: "runtime_config_unavailable" });
  });

  it("skips cleanly on empty prompts, truncated length stops, or model errors without throwing", async () => {
    const models = createConclaveModels("faux");
    const t = fakeCore.root("lead", "ps_err");
    fakeCore.autoTitleCalls = [];

    expect(await generateSessionTitle({ rootTaskId: t.task_id, prompt: "   " }, { core, models })).toEqual({
      status: "skipped",
      reason: "empty_prompt",
    });

    models.faux!.setResponses([fauxAssistantMessage([fauxText("Truncated Mid")], { stopReason: "length" })]);
    expect(
      await generateSessionTitle(
        { rootTaskId: t.task_id, prompt: "Summarize credit memo" },
        { core, models },
      ),
    ).toEqual({ status: "skipped", reason: "length" });

    models.faux!.setResponses([
      fauxAssistantMessage([], { stopReason: "error", errorMessage: "rate limited" }),
    ]);
    expect(
      await generateSessionTitle(
        { rootTaskId: t.task_id, prompt: "Summarize credit memo" },
        { core, models },
      ),
    ).toEqual({ status: "skipped", reason: "error" });
    expect(fakeCore.autoTitleCalls).toEqual([]);
  });
});
