import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { describe, expect, it } from "vitest";
import { isReplaySafe, runHarness } from "../../src/index.ts";
import { core, deps } from "./setup.ts";

describe("runHarness", () => {
  it("shows the model core's own words when a newer version refuses its revision, and lets it go on", async () => {
    const d = deps();
    const { CoreHttpError } = await import("../../src/core/errors.ts");
    const message =
      "Somebody saved version 3 of this document (artifact_id art_v3) after the one you named, so nothing was saved now.";
    const newerCore = Object.create(d.core) as typeof d.core;
    newerCore.reviseTaskArtifact = async () => {
      throw new CoreHttpError(
        409,
        { code: "newer_version", message, artifact_id: "art_v3", version: 3 },
        "raw",
      );
    };
    let seen = "";
    d.models.faux!.setResponses([
      fauxAssistantMessage(
        [fauxToolCall("artifacts__revise", { artifact_id: "art_v2", edits: [{ find: "a", replace: "b" }] })],
        { stopReason: "toolUse" },
      ),
      (ctx) => {
        seen = JSON.stringify(ctx.messages.at(-1));
        return fauxAssistantMessage([fauxText("Read the newest version next.")]);
      },
    ]);
    const task = core.root("lead");
    const out = await runHarness(
      { rootTaskId: task.task_id, prompt: "Revise the note", workflowId: "wf-newer-version" },
      { ...d, core: newerCore },
    );
    expect(seen).toContain(message);
    expect(seen).not.toContain("membership");
    expect(out).toMatchObject({ kind: "done", text: "Read the newest version next." });
  });

  it("creates and surgically revises interactive artifacts, propagates IDs onto RunOutcome, and enforces replay/kill-switch guards", async () => {
    const { isReplaySafe } = await import("../../src/extension/tool-rules/replay.ts");
    expect(isReplaySafe("artifacts.read")).toBe(true);
    expect(isReplaySafe("artifacts.create", new Set(["artifacts.create"]))).toBe(false);
    expect(isReplaySafe("artifacts.revise", new Set(["artifacts.revise"]))).toBe(false);

    const d = deps();
    let createdId = "";
    d.models.faux!.setResponses([
      fauxAssistantMessage(
        [
          fauxToolCall("artifacts__create", {
            render_mode: "chart",
            title: "Leverage Bridge",
            content: JSON.stringify({
              type: "waterfall",
              title: "Leverage Bridge",
              xKey: "stage",
              series: [{ key: "val", label: "Leverage" }],
              data: [
                { stage: "Opening", val: 3.5 },
                { stage: "Closing", val: 4.4, isTotal: true },
              ],
            }),
          }),
        ],
        { stopReason: "toolUse" },
      ),
      (ctx) => {
        const last = ctx.messages.at(-1) as { content?: { text?: string }[] } | undefined;
        const parsed = JSON.parse(last?.content?.[0]?.text ?? "{}") as { artifact_id?: string };
        createdId = parsed.artifact_id ?? "";
        return fauxAssistantMessage(
          [
            fauxToolCall("artifacts__revise", {
              artifact_id: createdId,
              edits: [{ find: "4.4", replace: "4.8" }],
              summary: "Updated stress case",
            }),
          ],
          { stopReason: "toolUse" },
        );
      },
      fauxAssistantMessage([fauxText("Created v1 and revised to v2.")]),
    ]);
    const task = core.root("lead");
    const out = await runHarness(
      { rootTaskId: task.task_id, prompt: "Build leverage waterfall chart", workflowId: "wf-art-1" },
      d,
    );
    expect(out.kind).toBe("done");
    if (out.kind === "done") {
      expect(out.artifacts.length).toBe(2);
      expect(out.artifacts[0]).toBe(createdId);
      const v2 = core.artifacts.get(out.artifacts[1]!);
      expect(v2?.version).toBe(2);
      expect(v2?.inline_content).toContain("4.8");
    }

    core.toolGates.set("artifacts.create", {
      status: "blocked",
      reason: "artifacts.create disabled by platform policy",
    });
    const beforeCount = core.artifacts.size;
    try {
      d.models.faux!.setResponses([
        fauxAssistantMessage(
          [
            fauxToolCall("artifacts__create", {
              render_mode: "markdown",
              title: "Blocked",
              content: "nope",
            }),
          ],
          { stopReason: "toolUse" },
        ),
        fauxAssistantMessage([fauxText("Artifact creation blocked by policy.")]),
      ]);
      const t2 = core.root("lead");
      const out2 = await runHarness(
        { rootTaskId: t2.task_id, prompt: "Create markdown", workflowId: "wf-art-kill" },
        d,
      );
      expect(out2.kind).toBe("done");
      expect(core.artifacts.size).toBe(beforeCount);
    } finally {
      core.toolGates.delete("artifacts.create");
    }

    core.artifacts.set("art_unseen_99", {
      artifact_id: "art_unseen_99",
      series_id: "art_unseen_99",
      version: 1,
      parent_artifact_id: null,
      name: "memo.md",
      title: "Unseen Memo",
      kind: "markdown",
      render_mode: "markdown",
      mime_type: "text/markdown",
      size_bytes: 34,
      label_ids: [7],
      content_sha256: "sha256:unseen",
      inline_content: "# Secret Heading\nLeverage is 3.25x",
    });
    const t3 = core.root("lead");
    const d3 = deps();
    const { planner } = await import("../../src/models/scripted/planner.ts");
    d3.models.faux!.setResponses([planner, planner, planner]);
    const out3 = await runHarness(
      {
        rootTaskId: t3.task_id,
        prompt: "Revise artifact art_unseen_99 to 4.95x",
        workflowId: "wf-art-read-rev",
      },
      d3,
    );
    expect(out3.kind).toBe("done");
    if (out3.kind === "done") {
      expect(out3.artifacts.length).toBe(1);
      const v2 = core.artifacts.get(out3.artifacts[0]!);
      expect(v2?.version).toBe(2);
      expect(v2?.inline_content).toContain("4.95");
    }
  });
});
