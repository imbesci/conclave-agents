import { expect, it } from "vitest";

import { createConclaveModels } from "../../src/models/create.ts";
import { failureReason } from "../../src/models/failures.ts";
import { MAX_OUTPUT_TOKENS } from "../../src/models/limits.ts";

it("never asks OpenRouter to set aside credit for a million-token answer", () => {
  const all = createConclaveModels("openrouter").models.getModels("openrouter");
  expect(all.length).toBeGreaterThan(10);
  expect(Math.max(...all.map((m) => m.maxTokens))).toBe(MAX_OUTPUT_TOKENS);
});

it("says in plain words why the model stopped", () => {
  expect(failureReason("model_error", '402: {"message":"This request requires more credits"}')).toContain(
    "low on credit",
  );
  expect(failureReason("model_error", "429: slow down")).toContain("too many requests");
  expect(failureReason("model_error")).toBe("the model returned an error. Try again, or pick another model");
  expect(failureReason("cancelled", "402")).toBe("cancelled");
});
