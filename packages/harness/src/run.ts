/**
 * One activation of a task's harness: open its storage under a lease, deliver any approval decisions and steers,
 * run until the answer settles or every live task is asleep (or cancelled), then close.
 */
import { join } from "node:path";
import { randomUUID } from "node:crypto";

import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import {
  AssistantEntry,
  createRegistry,
  Harness,
  type Storage,
  type TaskId,
  type Wake,
} from "@earendil-works/pi-durable";
import { openNodeJsonlStorage } from "@earendil-works/pi-durable/storage/jsonl/node";
import { agent, serversOf, toolMatches } from "@conclave/agent-defs";

import { CoreHttpError, type CoreClient, type TaskRecord } from "./core.ts";
import {
  ApprovalDecided,
  ConclaveSeen,
  ConclaveTask,
  conclaveExtension,
} from "./extension.ts";
import type { McpBridge, McpTool } from "./mcp.ts";
import type { ConclaveModels } from "./models.ts";
import {
  fenced,
  type LeaseStore,
  type ParkStore,
  type SteerStore,
  type StepStore,
} from "./state.ts";
import { otelTelemetry } from "./telemetry.ts";

export type RunInput = {
  rootTaskId: string;
  prompt: string;
  workflowId: string;
  decisions?: { approvalId: string; piTaskId: string; status: string }[];
  steers?: { steerId: string; author: string; text: string }[];
  cancel?: boolean;
  budgetMs?: number;
};

export type RunOutcome =
  | { kind: "done"; text: string; artifacts: string[] }
  | { kind: "failed"; reason: string }
  | { kind: "cancelled" }
  | { kind: "asleep"; wakeAt?: number; pendingApprovals: number };

export type RunDeps = {
  core: CoreClient;
  bridge: McpBridge;
  models: ConclaveModels;
  leases: LeaseStore;
  parks: ParkStore;
  steps?: StepStore;
  steers?: SteerStore;
  harnessDir: string;
  /** Called while the activation runs, so a supervisor can tell it's alive (Temporal heartbeats). */
  heartbeat?: () => void;
  /** Fires immediately when the supervisor cancels this activation. */
  signal?: AbortSignal;
  openStorage?: (dir: string) => Promise<Storage>;
};

const PROBE: Record<string, string> = { sandbox: "sandbox.list_files" };
const MAX_TASK_MS = Number(process.env.CONCLAVE_TASK_MAX_MS ?? 30 * 60 * 1000);

/** Tool declarations for every server the root role or its delegates may use, within the root task's scope. */
async function discover(task: TaskRecord, deps: RunDeps): Promise<McpTool[]> {
  const root = agent(task.agent_role);
  const roles = [root, ...root.delegates.map(agent)];
  const servers = [...new Set(roles.flatMap(serversOf))].filter(
    (s) => deps.bridge.servers[s],
  );
  const tools: McpTool[] = [];
  for (const server of servers) {
    const pattern = task.scope.find((p) => p.startsWith(`${server}.`));
    if (!pattern) continue;
    const probe = pattern.endsWith(".*")
      ? (PROBE[server] ?? `${server}.list`)
      : pattern;
    try {
      tools.push(
        ...(await deps.bridge.list(server, () =>
          deps.core.mint(task.task_id, probe),
        )),
      );
    } catch {
      // A server the task can't reach just isn't offered.
    }
  }
  return tools.filter((t) =>
    task.scope.some((p) => toolMatches(p, `${t.server}.${t.name}`)),
  );
}

function answerText(message: unknown): string {
  const content = (message as { content?: unknown })?.content;
  if (!Array.isArray(content))
    return typeof content === "string" ? content : "";
  return content
    .filter((c) => c?.type === "text")
    .map((c) => c.text)
    .join("\n")
    .trim();
}

export async function runHarness(
  input: RunInput,
  deps: RunDeps,
): Promise<RunOutcome> {
  const context = BACKGROUND_CONTEXT;
  const task = await deps.core.getTask(input.rootTaskId);
  if (input.cancel || task.status === "cancelled" || deps.signal?.aborted) {
    return { kind: "cancelled" };
  }
  const def = agent(task.agent_role);
  const tools = await discover(task, deps);
  const rtCfg = await deps.core.runtimeConfig().catch(() => undefined);
  const oneLine = (raw: string | undefined, maxLen: number): string =>
    (raw ?? "")
      .replace(/[\x00-\x1f\x7f]+/g, " ")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, maxLen);

  let sawInit409 = false;
  const handleInitErr = <T>(label: string, fallback: T) => (err: unknown): T => {
    if (err instanceof CoreHttpError && err.status === 409) {
      sawInit409 = true;
      return fallback;
    }
    if (!(err instanceof CoreHttpError && err.status === 404)) {
      console.warn(`conclave-harness: failed to fetch ${label}:`, err);
    }
    return fallback;
  };

  const [roomFiles, pinnedMemRes, taskSkills] = await Promise.all([
    deps.core.listRoomFiles(task.task_id).catch(handleInitErr("room-files", [])),
    deps.core.listTaskMemories?.(task.task_id, 10).catch(
      handleInitErr("memories", { memories: [], total_count: 0, truncated: false }),
    ) ?? Promise.resolve({ memories: [], total_count: 0, truncated: false }),
    deps.core.listTaskSkills?.(task.task_id).catch(handleInitErr("skills", [])) ??
      Promise.resolve([]),
  ]);
  // Pass2-H2: A benign member join advances space.current_epoch (returning 409 on room-context routes)
  // while leaving the task `running` so it can finish & deliver privately to its requester. Only cancel if
  // core confirms the task is no longer running!
  if (sawInit409) {
    const latest = await deps.core.getTask(task.task_id).catch(() => task);
    if (latest.status !== "running") {
      return { kind: "cancelled" };
    }
  }

  const roomFilesSummary = roomFiles.length
    ? [
        "<uploaded_room_files>",
        "Uploaded files available in this room (use room_files__search / room_files__read or delegate artifact_id to analyst sandbox):",
        ...roomFiles.map(
          (f) =>
            `- ${oneLine(f.name, 140)} (artifact_id=${f.artifact_id}, kind=${oneLine(f.kind, 32)}${f.page_count ? `, pages=${f.page_count}` : ""})`,
        ),
        "</uploaded_room_files>",
      ].join("\n")
    : undefined;

  let pinnedMemoriesSummary: string | undefined;
  if (pinnedMemRes.memories.length) {
    const lines: string[] = [];
    let anyClipped = pinnedMemRes.truncated;
    let totalChars = 0;
    const MAX_PIN_TOTAL_CHARS = 3_500;
    for (const m of pinnedMemRes.memories.slice(0, 10)) {
      const heading = m.title ? `[${oneLine(m.title, 120)}] ` : "";
      const rawBody = oneLine(m.body, 4000);
      const clipped = rawBody.length > 360;
      if (clipped) anyClipped = true;
      const snippet = clipped ? `${rawBody.slice(0, 360)}…` : rawBody;
      const entry = `- (${m.memory_id}) ${heading}${snippet}`;
      if (totalChars + entry.length > MAX_PIN_TOTAL_CHARS && lines.length > 0) {
        anyClipped = true;
        break;
      }
      lines.push(entry);
      totalChars += entry.length + 1;
    }
    const header = anyClipped
      ? `Pinned room context (showing ${lines.length} of ${pinnedMemRes.total_count}; some entries truncated — call memory__read with memory_id for full text; cite memory_id if relied on):`
      : "Pinned room context (user-curated reference notes for this room's current epoch; cite memory_id if relied on):";
    pinnedMemoriesSummary = [
      "<pinned_room_context>",
      header,
      ...lines,
      "</pinned_room_context>",
    ].join("\n");
  }

  const skillsSummary = taskSkills.length
    ? [
        "<available_skills>",
        "Available Conclave skills (call skills__load with slug to load full checklist):",
        ...taskSkills.slice(0, 30).map((s) => {
          const nm = oneLine(s.name, 90);
          const desc = oneLine(s.description, 100);
          return `- /${oneLine(s.slug, 48)} (${nm}${desc ? `: ${desc}` : ""})`;
        }),
        "</available_skills>",
      ].join("\n")
    : undefined;
  const extraReplaySafe = rtCfg?.replay_safe_tools?.length
    ? new Set(rtCfg.replay_safe_tools)
    : undefined;
  const resolveModelForRole = (role: string) => {
    const base = deps.models.forRole
      ? deps.models.forRole(role)
      : deps.models.model;
    if (base.provider !== "amazon-bedrock" || !rtCfg) return base;
    const isSpec = agent(role).modelTier === "specialist";
    const candidate = (isSpec ? rtCfg.specialist_model : rtCfg.lead_model)?.trim();
    if (!candidate) return base;
    if (deps.models.models.getModel(base.provider as never, candidate)) {
      return { ...base, modelId: candidate };
    }
    console.warn(
      `ignoring unrecognized ${base.provider} model override "${candidate}" for role "${role}"; falling back to "${base.modelId}"`,
    );
    return base;
  };
  const conclave = conclaveExtension(tools, {
    core: deps.core,
    bridge: deps.bridge,
    parks: deps.parks,
    steps: deps.steps,
    workflowId: input.workflowId,
    modelForRole: resolveModelForRole,
    extraReplaySafe,
    roomFilesSummary,
    pinnedMemoriesSummary,
    skillsSummary,
  });
  const registry = createRegistry();
  registry.install(conclave.extension);

  const lease = await deps.leases.acquire(
    input.rootTaskId,
    `${input.workflowId}:${randomUUID()}`,
  );
  const renew = setInterval(() => {
    void lease.renew().catch(() => undefined);
    deps.heartbeat?.();
  }, 10_000);
  let quiet: () => void = () => {};
  let quietTimer: NodeJS.Timeout | undefined;
  let steerTimer: NodeJS.Timeout | undefined;
  let budgetTimer: NodeJS.Timeout | undefined;
  const onWake = (wake: Wake) => {
    if (!wake.active) quiet();
  };
  const dir = join(deps.harnessDir, input.rootTaskId);
  const storage = fenced(
    await (
      deps.openStorage ??
      ((d) => openNodeJsonlStorage(d, context, { fsync: true }))
    )(dir),
    lease,
  );
  const harness = await Harness.open(
    storage,
    {
      models: deps.models.models,
      registry,
      onWake,
      identity: { attribution: null },
      telemetry: otelTelemetry(),
      settings: { toolExecution: "parallel", retry: { maxRetries: 3 } },
    },
    context,
  );
  let abortedBySignal = false;
  let abortedByBudget = false;
  let onAbort: (() => void) | undefined;
  let streamFlushTimer: NodeJS.Timeout | undefined;
  let detachObserver: (() => void) | undefined;
  try {
    for (const d of input.decisions ?? []) {
      await harness.signal(
        Number(d.piTaskId) as TaskId,
        ApprovalDecided,
        d.approvalId,
        { status: d.status },
        context,
      );
    }
    const rootModel = resolveModelForRole(def.role);
    const root = await harness.root(context, {
      agent: {
        model: rootModel,
        tools: conclave.toolsFor(def.role),
        instructions: def.instructions,
        maxTurns: def.maxTurns,
      },
      init: async (tx, id) => {
        Object.assign(await tx.doc(ConclaveTask, id), {
          taskId: task.task_id,
          rootTaskId: task.root_task_id,
          role: def.role,
          spaceId: task.space_id,
          requestedBy: task.requested_by,
        });
      },
    });

    // Live token & thinking observer over Pi Durable's `pi.live` document, coalesced at ~45ms (~22fps).
    // Seed seq monotonically with wall-clock ms so resumes after sleep/approval always advance seq (M1).
    let streamSeq = Date.now() * 1000;
    let lastSentText = "";
    let lastSentThinking = "";
    let pendingText = "";
    let pendingThinking = "";
    // Serialize per-task stream POSTs in a promise chain so frames never arrive out of order (M8).
    let streamChain: Promise<void> = Promise.resolve();
    const enqueueStream = (
      ev: Parameters<NonNullable<typeof deps.core.pushStream>>[1],
    ) => {
      if (!deps.core.pushStream) return;
      streamChain = streamChain
        .then(() => deps.core.pushStream?.(task.root_task_id, ev))
        .catch(() => undefined);
    };
    const flushStream = () => {
      streamFlushTimer = undefined;
      if (pendingText !== lastSentText && pendingText.length > 0) {
        const isAppend = pendingText.startsWith(lastSentText);
        const delta = isAppend
          ? pendingText.slice(lastSentText.length)
          : pendingText;
        const reset = lastSentText.length > 0 && !isAppend;
        lastSentText = pendingText;
        enqueueStream({
          kind: "token",
          seq: ++streamSeq,
          role: def.role,
          text: pendingText,
          delta,
          ...(reset ? { reset: true } : {}),
        });
      }
      if (pendingThinking !== lastSentThinking && pendingThinking.length > 0) {
        const isAppend = pendingThinking.startsWith(lastSentThinking);
        const delta = isAppend
          ? pendingThinking.slice(lastSentThinking.length)
          : pendingThinking;
        const reset = lastSentThinking.length > 0 && !isAppend;
        lastSentThinking = pendingThinking;
        enqueueStream({
          kind: "thinking",
          seq: ++streamSeq,
          role: def.role,
          thinking: pendingThinking,
          delta,
          ...(reset ? { reset: true } : {}),
        });
      }
    };
    const scheduleFlush = () => {
      if (!streamFlushTimer) {
        streamFlushTimer = setTimeout(flushStream, 45);
      }
    };
    const handleView = (view: { docs: Readonly<Record<string, unknown>> }) => {
      const liveDoc = view.docs["pi.live"] as
        | {
            generation?: {
              message?: {
                content?: { type?: string; text?: string; thinking?: string }[];
              };
            };
          }
        | undefined;
      const blocks = liveDoc?.generation?.message?.content;
      if (!Array.isArray(blocks)) return;
      const txt = blocks
        .filter((b) => b?.type === "text" && typeof b.text === "string")
        .map((b) => b.text!)
        .join("");
      const thk = blocks
        .filter((b) => b?.type === "thinking" && typeof b.thinking === "string")
        .map((b) => b.thinking!)
        .join("");
      if (txt && txt !== pendingText) {
        pendingText = txt;
        scheduleFlush();
      }
      if (thk && thk !== pendingThinking) {
        pendingThinking = thk;
        scheduleFlush();
      }
    };
    const obs = await harness
      .observeConversation(
        root.id,
        {
          advance(call) {
            if (call.kind === "value") handleView(call.value);
          },
          end() {},
        },
        context,
        { min: 1, max: 2 },
      )
      .catch(() => undefined);
    if (obs) {
      handleView(obs.value);
      detachObserver = () => obs.detach();
    }
    if (input.cancel || deps.signal?.aborted) {
      await root.abort(context, { background: true });
      return { kind: "cancelled" };
    }
    const submission = await root.submit(
      {
        type: "input",
        content: input.prompt,
        requestId: `conclave:${task.task_id}`,
      },
      context,
    );

    // Apply steers passed in on activation plus any newly queued steers persisted while running.
    const applySteer = async (s: {
      steerId: string;
      author: string;
      text: string;
    }) => {
      try {
        await root.submit(
          {
            type: "input",
            content: `[Steer from ${s.author}]: ${s.text}`,
            whenBusy: "steer",
            requestId: `steer:${s.steerId}`,
          },
          context,
        );
        await deps.steers?.markSteerApplied(s.steerId);
      } catch {
        // Already applied or conversation settled.
      }
    };
    for (const s of input.steers ?? []) await applySteer(s);
    if (deps.steers) {
      steerTimer = setInterval(() => {
        void deps
          .steers!.pendingSteers(input.rootTaskId)
          .then(async (list) => {
            for (const s of list) await applySteer(s);
          })
          .catch(() => undefined);
      }, 1_500);
    }

    onAbort = () => {
      abortedBySignal = true;
      void root.abort(context, { background: true }).catch(() => undefined);
    };
    deps.signal?.addEventListener("abort", onAbort, { once: true });

    const cfgMaxMs =
      rtCfg?.max_task_runtime_seconds && rtCfg.max_task_runtime_seconds >= 30
        ? rtCfg.max_task_runtime_seconds * 1000
        : MAX_TASK_MS;
    const effectiveMaxMs = Math.min(MAX_TASK_MS, cfgMaxMs);
    const budgetMs = Math.max(
      1_000,
      Math.min(input.budgetMs ?? effectiveMaxMs, effectiveMaxMs),
    );
    budgetTimer = setTimeout(() => {
      abortedByBudget = true;
      void root.abort(context, { background: true }).catch(() => undefined);
    }, budgetMs);

    harness.resume();

    const settled = await new Promise<
      Awaited<ReturnType<typeof submission.wait>> | undefined
    >((resolve, reject) => {
      submission.wait(context).then(resolve, reject);
      quiet = () => {
        clearTimeout(quietTimer);
        quietTimer = setTimeout(() => {
          if (!harness.wake().active) resolve(undefined);
        }, 250);
      };
      if (!harness.wake().active) quiet();
    });

    if (abortedBySignal || deps.signal?.aborted) {
      return { kind: "cancelled" };
    }
    if (abortedByBudget) {
      return { kind: "failed", reason: "task exceeded its wall-clock budget" };
    }
    if (!settled) {
      const parks = (await harness.inspect(context)).tasks.filter(
        (t) => t.state.kind === "sleeping",
      ).length;
      // Clear ephemeral draft while parked for approval so the card doesn't sit stale (M1).
      clearTimeout(streamFlushTimer);
      enqueueStream({ kind: "clear" });
      await streamChain;
      return {
        kind: "asleep",
        wakeAt: harness.wake().at,
        pendingApprovals: parks,
      };
    }
    if (settled.status !== "done" || settled.type !== "input") {
      return {
        kind: "failed",
        reason: (settled as { reason?: string }).reason ?? settled.status,
      };
    }
    // If the task was cancelled or revoked mid-turn (e.g. MintDenied terminate), never return "done".
    const latest = await deps.core
      .getTask(input.rootTaskId)
      .catch(() => undefined);
    if (latest && latest.status === "cancelled") {
      return { kind: "cancelled" };
    }
    const entry = await root.commit(
      (tx) => tx.entry(AssistantEntry, settled.answer),
      context,
    );
    const seen = await harness.snapshot(ConclaveSeen, root.id, context);
    const finalText = answerText(entry?.model?.[0]);
    if (finalText && finalText !== lastSentText) {
      const isAppend = finalText.startsWith(lastSentText);
      const reset = lastSentText.length > 0 && !isAppend;
      enqueueStream({
        kind: "token",
        seq: ++streamSeq,
        role: def.role,
        text: finalText,
        delta: isAppend ? finalText.slice(lastSentText.length) : finalText,
        ...(reset ? { reset: true } : {}),
      });
    }
    await streamChain;
    return {
      kind: "done",
      text: finalText,
      artifacts: [...(seen?.artifacts ?? [])],
    };
  } finally {
    if (onAbort) deps.signal?.removeEventListener("abort", onAbort);
    quiet = () => {};
    clearTimeout(quietTimer);
    clearTimeout(budgetTimer);
    clearTimeout(streamFlushTimer);
    clearInterval(steerTimer);
    clearInterval(renew);
    detachObserver?.();
    await harness.close(context);
    await lease.release().catch(() => undefined);
  }
}
