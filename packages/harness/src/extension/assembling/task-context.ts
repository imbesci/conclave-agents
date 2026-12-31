import { type PromptSection, type ToolRegistration, section } from "@earendil-works/pi-durable";
import { toolDirectory, domainNotes } from "../../tool-search/directory.ts";
import { type ToolDomain, TOOL_SEARCH } from "../../tool-search/types.ts";
import { ASK_GUIDELINES, NOBODY_ANSWERS } from "../../questions/parameters.ts";
import { ASK_TOOL } from "../../questions/tool.ts";
import type { Deps } from "../dependencies.ts";
import { sandboxGuide } from "../prompt/sandbox-guide.ts";
import { ConclaveTask } from "../task-documents.ts";
import { COLLECT_TOOL, MEMORY_SEARCH, MEMORY_REMEMBER } from "../tool-rules/names.ts";

export function taskContextSection(
  deps: Deps,
  domainOf: (tool: string) => string | undefined,
  domainInfo: (domain: string) => ToolDomain | undefined,
): PromptSection<ToolRegistration> {
  return section("conclave-context", async (input, context) => {
    const task = await input.read.snapshot(ConclaveTask, input.conversationId, context);
    if (!task?.taskId) return undefined;
    const parts: string[] = [`Your role: ${task.role}.`];
    const enabledNames = new Set([
      ...input.agent.tools.map((t) => t.name),
      ...(input.agent.deferred ?? []).map((t) => t.name),
    ]);
    if (!deps.isBackground && !deps.resultSchema && task.role === "lead") {
      const guideLines = [
        "<workspace_guidelines>",
        "- Cite exact source ids inline in backticks as you write, right after the statement, figure, quote or table row they support (e.g. `art_abc123#2`, `doc-123`, `rec-42`, `cell-...`). The reader sees a small number there that opens the source at that very passage, so cite the passage that says it, not just the document.",
        "- Write every id in full and in its own backticks, exactly as a tool returned it: `art_abc123#2` `art_abc123#5`, never `#5`, `#2,#5` or a range. Leave a statement without an id rather than guess one.",
        "- Ids are only for citing. Don't mention them in the text, call the files you made by their names, and don't add a list of sources or notes on what was verified: the app shows the sources under your answer.",
      ];
      if (enabledNames.has("delegate")) {
        guideLines.push(
          "- Use `delegate` when a request has several deliverables (e.g. a deck, a workbook and a PDF), independent questions across many sources, or a heavy analysis worth isolating. Gather what the pieces share once, save it in your sandbox if it is data, then call `delegate` for all pieces in the same turn so they run in parallel, each with a short `title`, a self-contained `task`, `seed_paths` for the sandbox files it needs, and `deliverables` for the files you want back.",
          "- A subagent starts with the common tools and those you have loaded. Name others it will need in `preload_tools`, and tell it in `task` which sources or services to use.",
          "- Set `effort` and `size` to fit each piece: `high` for real reasoning, `low` for mechanical builds and lookups.",
          "- Answer quick lookups and single-step questions yourself, without delegating.",
          "- Each subagent works in its own Python sandbox with the same tools as you. You get its answer and exported files back; check that the pieces agree and write the final answer yourself.",
          `- Read the \`<subagent_status>\` of each result. If a file is missing or the turns ran out, don't redo the work: \`continue\` that subagent with what is left${enabledNames.has(COLLECT_TOOL) ? `, or take a file it saved with \`${COLLECT_TOOL}\`` : ""}.`,
        );
      }
      if (enabledNames.has(ASK_TOOL)) guideLines.push(...ASK_GUIDELINES);
      if (enabledNames.has(MEMORY_SEARCH) || enabledNames.has(MEMORY_REMEMBER)) {
        guideLines.push(
          "- Check `<eligible_memory_directory>` and call `memory__search` / `memory__read` when prior preferences, conventions, or labelled notes may apply.",
          "- When the user corrects your output or explicitly asks you to remember a rule, call `memory__remember` with an exact verbatim `quote` copied from their message; never store secrets or volatile deal figures in memory.",
          "- When the user asks to remove, delete, drop, or forget an existing rule or memory, call `memory__request_removal` with its `memory_id` (never call `memory__remember` or `memory__update` to replace it with a removal note). If `memory__request_removal` returns `removed_directly: false`, tell the user accurately that a removal request is pending approval in their Inbox and the rule remains active until they approve it.",
        );
      }
      guideLines.push("</workspace_guidelines>");
      parts.push(guideLines.join("\n"));
    }
    if (deps.nobodyAnswers && !task.delegateTaskId) parts.push(NOBODY_ANSWERS);
    const sandboxFacts = sandboxGuide(enabledNames);
    if (sandboxFacts) parts.push(sandboxFacts);
    const loadable = enabledNames.has(TOOL_SEARCH)
      ? [...input.agent.tools.filter((t) => t.deferred), ...(input.agent.deferred ?? [])].map((t) => t.name)
      : [];
    const directory = toolDirectory(loadable, domainOf, domainInfo);
    if (directory.length) {
      parts.push(
        [
          "<finding_tools>",
          "- You have more tools than you are offered at once. Before you answer from memory what a tool could look up, work around a missing tool, or say that something isn't possible or available, look under <available_tools> and load what fits with `tool_search`.",
          "- Prefer a tool made for the job, a connected service or a house calculator to writing the same thing yourself in Python.",
          "- If a search finds nothing, try once more with other words or with a domain's name. If there is still nothing, say what was missing.",
          "</finding_tools>",
          "<available_tools>",
          "Additional permitted tools are available on demand via `tool_search` (by what you want to do, by the exact names below, or by domain name):",
          ...directory,
          "</available_tools>",
        ].join("\n"),
      );
    }
    const notes = domainNotes(
      [...enabledNames],
      new Set(loadable.flatMap((t) => domainOf(t) ?? [])),
      domainOf,
      domainInfo,
    );
    if (notes.length) {
      parts.push(
        [
          "<connected_services>",
          "About the services some of your tools belong to:",
          ...notes,
          "</connected_services>",
        ].join("\n"),
      );
    }
    const canUseSlidePacks =
      enabledNames.has("sandbox__office_create") ||
      enabledNames.has("sandbox__office_slide_packs") ||
      enabledNames.has("sandbox__office_slide_pack_inspect");
    if (enabledNames.has("scenarios__run") && deps.calculatorRules) parts.push(deps.calculatorRules);
    if (canUseSlidePacks && deps.slidePackRules) parts.push(deps.slidePackRules);
    return parts.join("\n\n");
  });
}
