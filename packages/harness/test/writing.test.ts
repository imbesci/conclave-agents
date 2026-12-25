/** What the room is told while the model is still writing a tool call. */
import { expect, it } from "vitest";

import { writingOf } from "../src/run.ts";

it("names the tool and counts the lines of the longest text being written", () => {
  expect(writingOf("python__run", { title: "Model", code: "a = 1\nb = 2\nprint(a + b)" })).toEqual({
    tool: "python.run",
    lines: 3,
  });
  expect(writingOf("room_files__list", {})).toEqual({ tool: "room_files.list", lines: 0 });
  expect(writingOf("room_files__list", undefined).lines).toBe(0);
});
