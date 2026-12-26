/** What the room is told while the model is still writing a tool call. */
import { expect, it } from "vitest";

import { writingOf } from "../src/run.ts";

it("names the tool, counts lines and chars, and includes a tail preview for code/file tools", () => {
  expect(writingOf("sandbox__python", { title: "Model", code: "a = 1\nb = 2\nprint(a + b)" })).toEqual({
    tool: "sandbox.python",
    lines: 3,
    chars: 24,
    preview: "a = 1\nb = 2\nprint(a + b)",
  });
  expect(writingOf("python__run", { title: "Model", code: "a = 1\nb = 2\nprint(a + b)" })).toEqual({
    tool: "python.run",
    lines: 3,
    chars: 24,
  });
  expect(writingOf("room_files__list", {})).toEqual({ tool: "room_files.list", lines: 0, chars: 0 });
  expect(writingOf("room_files__list", undefined).lines).toBe(0);
  expect(writingOf("room_files__list", undefined).chars).toBe(0);

  // Surrogate-pair safety: both short partial strings and >420-char truncated strings must never emit lone surrogates.
  const partialShort = writingOf("sandbox__python", { code: "x = 1 \ud83d" });
  expect(partialShort.preview).toBe("x = 1");
  expect(partialShort.preview).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/);

  const emojiCode = "x = '" + "😀".repeat(260) + "'";
  const out = writingOf("sandbox__python", { code: emojiCode });
  expect(out.preview).toBeDefined();
  expect(out.preview).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/);

  // Nested structured tool arguments (edits[].replace, diagram node labels) stream real progress instead of short ids.
  const revise = writingOf("artifacts__revise", {
    artifact_id: "art_1",
    edits: [{ find: "old", replace: "line 1\nline 2\nupdated narrative text" }],
  });
  expect(revise).toEqual({
    tool: "artifacts.revise",
    lines: 3,
    chars: 36,
    preview: "line 1\nline 2\nupdated narrative text",
  });
  const diagram = writingOf("diagrams__create", {
    title: "Arch",
    nodes: [{ id: "n1", label: "Payment Settlement Gateway (Primary)" }],
  });
  expect(diagram.chars).toBe(36);
  expect(diagram.preview).toBe("Payment Settlement Gateway (Primary)");
});
