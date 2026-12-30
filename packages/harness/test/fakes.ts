/** A fake core (tasks, broker) and real MCP servers over HTTP, for harness tests. */
import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import type { AddressInfo } from "node:net";

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { z } from "zod";
import { AGENTS, toolMatches } from "@conclave/agent-defs";
import { CORE_TOOL_MANIFEST } from "../src/tools/index.ts";

type Task = {
  task_id: string;
  space_id: string;
  epoch: number;
  requested_by: string;
  agent_role: string;
  agent_version: number;
  parent_task_id: string | null;
  title?: string;
  root_task_id: string;
  scope: string[];
  status: string;
  token_budget?: number | null;
  purpose?: string;
  purpose_ref?: string | null;
  result_schema?: Record<string, unknown> | null;
  workflow_id?: string | null;
  workflow_instructions?: string | null;
  workflow_write_policy?: string | null;
  workflow_output_mode?: string | null;
  auto_title?: boolean;
  can_ask?: boolean;
};

export type FakeQuestion = {
  question_id: string;
  task_id: string;
  call_id: string;
  workflow_id: string;
  question: Record<string, unknown>;
  status: string;
  /** What core says besides the status once it is settled. */
  settled: Record<string, unknown>;
  expires_at: string;
};

async function body(req: IncomingMessage): Promise<any> {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  const text = Buffer.concat(chunks).toString();
  return text ? JSON.parse(text) : undefined;
}

function send(res: ServerResponse, status: number, data: unknown) {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(data));
}

async function listen(server: Server): Promise<string> {
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

function intersect(
  child: readonly string[],
  parent: readonly string[],
): string[] {
  const out = new Set<string>();
  for (const c of child)
    for (const p of parent) {
      if (toolMatches(p, c) || p === c) out.add(c);
      else if (c === "*" || (c.endsWith(".*") && toolMatches(c, p))) out.add(p);
    }
  return [...out].sort();
}

export class FakeCore {
  tasks = new Map<string, Task>();
  mints: { task: string; tool: string; approval_id?: string }[] = [];
  delivered: { task: string; body: unknown }[] = [];
  /** Answer the next calls to this path ending (e.g. "deliver") with an error status instead. */
  failNext = new Map<string, { status: number; times: number; detail?: unknown }>();
  submitted: { task: string; result?: unknown; error?: string; usage?: Record<string, unknown> }[] = [];
  launches: { launch_id: string; task_id: string; prompt: string }[] = [];
  launchEvents: string[] = [];
  streamed: string[] = [];
  streamEvents: ({ task: string; kind: string } & Record<string, unknown>)[] = [];
  historyAsked: string[] = [];
  memoriesAsked: string[] = [];
  skillsAsked: string[] = [];
  roomFilesAsked: string[] = [];
  deliveredMeta: { task: string; author?: string; usage?: Record<string, unknown> }[] = [];
  approvals = new Map<string, string>();
  questions: FakeQuestion[] = [];
  questionWakes: FakeQuestion[] = [];
  questionsAsked = 0;
  /** People who may not read the questions. */
  shutOut = new Set<string>();
  roomFiles: {
    artifact_id: string;
    name: string;
    kind: string;
    page_count?: number;
    size_bytes?: number;
    text_state?: string;
    notice?: string;
  }[] = [];
  roomFileReads: { task: string; body: Record<string, unknown> }[] = [];
  roomFileSearches: { task: string; body: Record<string, unknown> }[] = [];
  externalReads: { task: string; server: string; items: unknown[] }[] = [];
  steerScreenReject?: (taskId: string, author: string, text: string) => boolean;
  gridCalls: { task: string; action: string; body: Record<string, unknown> }[] = [];
  platformCalls: { task: string; action: string; body: Record<string, unknown> }[] = [];
  toolGates = new Map<
    string,
    {
      approvalId?: string;
      status: "approval_required" | "approved" | "declined" | "blocked";
      reason?: string;
    }
  >();
  gateCalls: { tool: string; call_id?: string }[] = [];
  statuses: { task: string; status: string; usage?: Record<string, unknown> }[] = [];
  reopened: string[] = [];
  /** Seconds since a run was stopped, where it matters. */
  stoppedAgo = new Map<string, number>();
  autoTitleSpaces = new Set<string>();
  autoTitleCalls: { task: string; title: string }[] = [];
  autoTitleUpdated = true;
  autoTitleExistingName = "Existing Name";
  runtimeConfigOverride: Record<string, unknown> = {};
  providerSecrets = new Map<string, string>();
  connectorSecrets = new Map<string, string>();
  userConnectorSecrets = new Map<string, string>();
  workflowState = new Map<string, unknown>();
  digestItems: Record<string, unknown>[] = [];
  emittedBusEvents: Record<string, unknown>[] = [];
  memories: {
    memory_id: string;
    title: string;
    body: string;
    created_by: string;
    created_by_name?: string;
  }[] = [];
  memoryContextPack: {
    standing_corrections: Array<{ memory_id: string; scope: string; kind: string; authority: string; title: string; body: string; subject_key?: string }>;
    active_directives: Array<{ memory_id: string; scope: string; kind: string; authority: string; title: string; body: string; subject_key?: string }>;
    pinned_room_notes: Array<{ memory_id: string; scope: string; kind: string; authority: string; title: string; body: string; created_by?: string; created_by_name?: string; truncated?: boolean }>;
    directory: Array<{ memory_id: string; scope: string; kind: string; authority: string; title: string; subject_key?: string }>;
    recalled: Array<{ memory_id: string; scope: string; kind: string; authority: string; title: string; body: string; subject_key?: string }>;
    eligible_count: number;
    has_restricted_discoverable: boolean;
    autonomous_memory_enabled?: boolean;
  } | null = null;
  liveCorrections: Array<{ memory_id: string; title: string; body: string; subject_key?: string }> | null = null;
  memoryToolCalls: Array<{ task: string; op: string; memoryId?: string; body?: unknown }> = [];
  skills: {
    skill_id: string;
    slug: string;
    scope: string;
    kind: string;
    name: string;
    description: string;
    instructions: string;
    preferred_role: string;
    tags: string[];
  }[] = [];
  skillLoads: { task: string; slug?: string }[] = [];
  /** Calls to core's monitor endpoints, and what to answer next (201 with a small monitor when empty). */
  monitorCalls: { method: string; path: string; body?: any }[] = [];
  monitorReplies: { status: number; data: unknown }[] = [];
  artifacts = new Map<
    string,
    {
      artifact_id: string;
      series_id: string;
      version: number;
      parent_artifact_id: string | null;
      name: string;
      title: string;
      kind: string;
      render_mode: string;
      mime_type: string;
      size_bytes: number;
      label_ids: number[];
      content_sha256: string;
      inline_content: string;
    }
  >();
  historyTurns: {
    message_id: string;
    role: "user" | "assistant";
    author: string;
    author_name: string;
    text: string;
    created_at: string;
    to_people?: boolean;
  }[] = [];
  historyEarlierHidden = false;
  /** How often a playbook is told that its room has no place. */
  roomBusyTimes = 0;
  /** Jobs of several runs, with how many more times each wants to be looked at. */
  jobs = new Map<string, number>();
  playbooks = new Map<
    string,
    {
      playbook_id: string;
      division_id: string | null;
      space_id: string;
      slug: string;
      name: string;
      version: number;
      prompt_template: string;
      role: string;
      schedule_cron: string | null;
      schedule_timezone: string;
      schedule_enabled: boolean;
    }
  >();
  scenarios = new Map<
    string,
    {
      scenario_id: string;
      artifact_id: string;
      series_id: string;
      version: number;
      title: string;
      url: string;
      document: Record<string, unknown>;
      results: { name: string; label: string; value: number; text: string; tone: string }[];
      label_ids: number[];
    }
  >();
  scenarioErrorOnce: { status: number; detail: unknown } | null = null;
  /** Answers whose required figures were checked, and what is missing while the calculator hasn't run. */
  figureChecks: string[] = [];
  missingFigures: Record<string, unknown>[] = [];
  taskCalculators: Array<{
    required_for?: string[];
    source: "library" | "room";
    calc_id?: string;
    slug?: string;
    scope: string;
    scope_label?: string;
    version: number;
    title: string;
    when_to_use?: string;
  }> = [];
  scenarioRuns: Array<Record<string, unknown>> = [];
  diagrams = new Map<
    string,
    {
      diagram_id: string;
      artifact_id: string;
      series_id: string;
      version: number;
      title: string;
      description: string;
      url: string;
      summary: {
        nodes: Record<string, unknown>[];
        edges: Record<string, unknown>[];
        node_count: number;
        edge_count: number;
      };
      label_ids: number[];
      has_unsaved_live_edits?: boolean;
    }
  >();
  diagramErrorOnce: { status: number; detail: unknown } | null = null;
  url = "";
  private server = createServer((req, res) => void this.handle(req, res));
  private n = 0;

  async start() {
    this.url = await listen(this.server);
    return this;
  }

  stop() {
    this.server.close();
  }

  root(role: string, spaceId = "room"): Task {
    const id = `t_${++this.n}`;
    const t: Task = {
      task_id: id,
      space_id: spaceId,
      epoch: 1,
      requested_by: "ana",
      agent_role: role,
      agent_version: 1,
      parent_task_id: null,
      root_task_id: id,
      scope: [...(AGENTS as any)[role].tools],
      status: "running",
      purpose: "chat",
    };
    this.tasks.set(id, t);
    return t;
  }

  /** Settle a question as core would, and queue the wake of its run. */
  settle(q: FakeQuestion, status: string, settled: Record<string, unknown> = {}) {
    q.status = status;
    q.settled = { question: q.question.question, go_on: true, note: "Go on.", ...settled };
    this.questionWakes.push(q);
  }

  private outcome(q: FakeQuestion) {
    return { question_id: q.question_id, status: q.status, expires_at: q.expires_at, ...q.settled };
  }

  private async questionRoute(req: IncomingMessage, res: ServerResponse, parts: string[]): Promise<boolean> {
    const reply = (status: number, data: unknown) => (send(res, status, data), true);
    if (parts[1] === "tasks" && parts[3] === "questions") {
      const b = await body(req);
      this.questionsAsked++;
      let q = this.questions.find((x) => x.task_id === parts[2] && x.call_id === b.call_id);
      if (!q) {
        const mine = this.questions.filter((x) => x.task_id === parts[2]);
        if (mine.length >= 3) return reply(409, { detail: { error: "question_limit", reason: "You have asked 3 times in this run." } });
        if (!b.question.why) {
          return reply(422, { detail: { error: "invalid_question", reason: "Correct it and ask again.", problems: ["why is missing"] } });
        }
        q = {
          question_id: `qst_${this.questions.length + 1}`,
          task_id: parts[2]!,
          call_id: b.call_id,
          workflow_id: b.workflow_id,
          question: b.question,
          status: "pending",
          settled: {},
          expires_at: new Date(Date.now() + 3 * 24 * 3600_000).toISOString(),
        };
        this.questions.push(q);
      }
      return reply(200, this.outcome(q));
    }
    if (parts[1] === "tasks" && parts[3] === "question-message") {
      const b = await body(req);
      const q = this.questions.find((x) => x.task_id === parts[2] && x.status === "pending");
      if (!q || this.shutOut.has(b.author)) return reply(200, { closed: false });
      this.settle(q, "answered", { answered_by: b.author, answer: b.text });
      return reply(200, { closed: true, question_id: q.question_id });
    }
    if (parts[1] === "questions" && parts[3] === "outcome") {
      return reply(200, this.outcome(this.questions.find((x) => x.question_id === parts[2])!));
    }
    if (parts[1] === "question-wakes" && parts[2] === "claim") return reply(200, this.questionWakes);
    if (parts[1] === "question-wakes" && parts[3] === "done") {
      this.questionWakes = this.questionWakes.filter((q) => q.question_id !== parts[2]);
      return reply(200, { ok: true });
    }
    return false;
  }

  private async handle(req: IncomingMessage, res: ServerResponse) {
    const url = new URL(req.url!, "http://x");
    const parts = url.pathname.split("/").filter(Boolean);
    const broken = this.failNext.get(`${req.method} ${parts.at(-1)}`);
    if (broken && broken.times-- > 0) {
      await body(req);
      return send(res, broken.status, { detail: broken.detail ?? "broken for a test" });
    }
    if (await this.questionRoute(req, res, parts)) return;
    if (req.method === "POST" && url.pathname === "/v1/task-tokens") {
      const { task_id, tool, approval_id } = await body(req);
      const t = this.tasks.get(task_id);
      if (!t) return send(res, 404, { detail: "unknown task" });
      if (t.status !== "running")
        return send(res, 403, { detail: { reason: `task is ${t.status}` } });
      if (!t.scope.some((p) => toolMatches(p, tool)))
        return send(res, 403, {
          detail: { reason: `${t.requested_by} may not use ${tool}` },
        });
      this.mints.push({ task: task_id, tool, ...(approval_id ? { approval_id } : {}) });
      return send(res, 200, {
        token: `tok|${task_id}|${tool}`,
        expires_at: 0,
        audience: tool.split(".")[0],
      });
    }
    if (
      req.method === "POST" &&
      url.pathname === "/v1/tasks/check-tool-approval"
    ) {
      const { tool, call_id } = await body(req);
      this.gateCalls.push({ tool, call_id });
      const gate = this.toolGates.get(tool);
      if (!gate) return send(res, 200, { status: "ok" });
      return send(res, 200, {
        status: gate.status,
        approval_id: gate.approvalId,
        reason: gate.reason,
      });
    }
    if (req.method === "GET" && url.pathname === "/v1/agent-tools/manifest") {
      return send(res, 200, { version: 1, tools: CORE_TOOL_MANIFEST });
    }
    if (req.method === "GET" && url.pathname === "/v1/config/runtime") {
      return send(res, 200, {
        version: 1,
        model_provider: "",
        lead_model: "",
        specialist_model: "",
        openrouter_secret_stored: this.providerSecrets.has("openrouter"),
        max_task_runtime_seconds: 1800,
        actions_frozen: false,
        disabled_servers: [],
        disabled_tools: [],
        replay_safe_tools: [],
        ...this.runtimeConfigOverride,
      });
    }
    if (
      req.method === "GET" &&
      parts[1] === "internal" &&
      parts[2] === "provider-secrets" &&
      parts.length === 4
    ) {
      const key = this.providerSecrets.get(parts[3]!);
      return send(res, 200, { configured: Boolean(key), api_key: key ?? "" });
    }
    if (
      req.method === "GET" &&
      parts[1] === "internal" &&
      parts[2] === "connector-secrets" &&
      parts.length === 4
    ) {
      const tok = this.connectorSecrets.get(parts[3]!);
      return send(res, 200, { configured: Boolean(tok), token: tok ?? "" });
    }
    if (
      req.method === "POST" &&
      parts[1] === "tasks" &&
      parts[3] === "steer:screen" &&
      parts.length === 4
    ) {
      const b = await body(req);
      if (this.steerScreenReject && this.steerScreenReject(parts[2]!, b.author, b.text)) {
        return send(res, 403, { detail: { error: "content_not_permitted", message: "This message cannot be posted in this room." } });
      }
      return send(res, 200, { allowed: true, label_ids: [] });
    }
    if (
      req.method === "POST" &&
      parts[1] === "tasks" &&
      parts[3] === "reads" &&
      parts.length === 4
    ) {
      const b = await body(req);
      this.externalReads.push({ task: parts[2]!, server: b.server, items: b.items ?? [] });
      return send(res, 200, { recorded: (b.items ?? []).length });
    }
    if (
      req.method === "GET" &&
      parts[1] === "tasks" &&
      parts[3] === "history" &&
      parts.length === 4
    ) {
      this.historyAsked.push(parts[2]!);
      return send(res, 200, {
        turns: this.historyTurns,
        truncated: false,
        ...(this.historyEarlierHidden ? { earlier_messages_hidden: true } : {}),
      });
    }
    if (req.method === "POST" && parts[1] === "supervised" && parts[4] === "tend") {
      const key = `${parts[2]}:${parts[3]}`;
      const left = this.jobs.get(key);
      if (!left) return send(res, 200, { again_in: null });
      this.jobs.set(key, left - 1);
      return send(res, 200, { again_in: 0.2 });
    }
    if (req.method === "GET" && url.pathname === "/v1/playbooks") {
      return send(res, 200, [...this.playbooks.values()]);
    }
    if (
      req.method === "POST" &&
      parts[1] === "playbooks" &&
      parts[3] === "trigger"
    ) {
      const pb = this.playbooks.get(parts[2]!);
      if (!pb) return send(res, 404, { detail: "unknown playbook" });
      const b = await body(req);
      if ((b?.trigger_kind ?? "scheduled") === "scheduled" && !pb.schedule_enabled) {
        return send(res, 200, { skipped: true, reason: "playbook schedule is paused" });
      }
      if (this.roomBusyTimes > 0) {
        this.roomBusyTimes -= 1;
        return send(res, 200, { skipped: true, busy: true, reason: "room concurrency limit (3) reached" });
      }
      const t = this.root(pb.role, pb.space_id);
      return send(res, 200, {
        skipped: false,
        run_id: `pbr_${this.n}`,
        playbook_id: pb.playbook_id,
        task_id: t.task_id,
        space_id: pb.space_id,
        epoch: t.epoch,
        prompt: pb.prompt_template,
        role: pb.role,
        allowed_tools: [],
      });
    }
    if (req.method === "POST" && url.pathname === "/v1/tasks") {
      const b = await body(req);
      if (!b.parent_task_id) {
        const id = `t_${++this.n}`;
        const spaceId = String(b.space_id ?? "room");
        const autoTitle = this.autoTitleSpaces.delete(spaceId);
        const role = String(b.agent_role ?? "lead");
        const t: Task = {
          task_id: id,
          space_id: spaceId,
          epoch: 1,
          requested_by: String(b.requested_by ?? "ana"),
          agent_role: role,
          agent_version: 1,
          parent_task_id: null,
          root_task_id: id,
          scope: [...((AGENTS as any)[role]?.tools ?? [])],
          status: "running",
          purpose: "chat",
          auto_title: autoTitle,
          can_ask: b.can_ask === true,
        };
        this.tasks.set(id, t);
        return send(res, 200, t);
      }
      const parent = this.tasks.get(b.parent_task_id)!;
      const id = `t_${++this.n}`;
      let scope = intersect((AGENTS as any)[b.agent_role].tools, parent.scope);
      if (b.allowed_tools) scope = intersect(b.allowed_tools, scope);
      const t: Task = {
        ...parent,
        task_id: id,
        agent_role: b.agent_role,
        parent_task_id: parent.task_id,
        title: b.title,
        scope,
        status: "running",
      };
      this.tasks.set(id, t);
      return send(res, 200, t);
    }
    if (
      req.method === "POST" &&
      parts[1] === "tasks" &&
      parts[3] === "auto-title" &&
      parts.length === 4
    ) {
      const b = await body(req);
      const taskId = parts[2]!;
      const task = this.tasks.get(taskId);
      const title = String(b?.title ?? "").trim();
      this.autoTitleCalls.push({ task: taskId, title });
      return send(res, 200, {
        updated: this.autoTitleUpdated,
        space_id: task?.space_id ?? "ps_test",
        name: this.autoTitleUpdated ? title : this.autoTitleExistingName,
      });
    }
    if (req.method === "POST" && parts[1] === "tasks" && parts[3] === "stream") {
      this.streamed.push(parts[2]!);
      this.streamEvents.push({ task: parts[2]!, ...(await body(req)) });
      return send(res, 200, { ok: true });
    }
    if (req.method === "POST" && url.pathname === "/v1/launches/claim") {
      return send(res, 200, this.launches.splice(0, (await body(req)).limit));
    }
    if (req.method === "POST" && parts[1] === "launches" && parts.length === 4) {
      this.launchEvents.push(`${parts[2]}:${parts[3]}`);
      return send(res, 200, { ok: true });
    }
    if (req.method === "POST" && parts[1] === "tasks" && parts[3] === "result") {
      this.submitted.push({ task: parts[2]!, ...(await body(req)) });
      const t = this.tasks.get(parts[2]!);
      if (t) t.status = "done";
      return send(res, 200, { ok: true, status: "done" });
    }
    if (
      req.method === "POST" &&
      parts[1] === "tasks" &&
      parts[3] === "deliver"
    ) {
      const b = await body(req);
      this.delivered.push({ task: parts[2]!, body: b.body });
      this.deliveredMeta.push({
        task: parts[2]!,
        author: b.author,
        usage: b.usage,
      });
      return send(res, 200, {
        delivered_to: "space",
        space_id: "room",
        message_id: `msg_${this.delivered.length}`,
      });
    }
    if (
      req.method === "GET" &&
      parts[1] === "tasks" &&
      (parts[3] === "files" || parts[3] === "room-files") &&
      parts.length === 4
    ) {
      this.roomFilesAsked.push(parts[2]!);
      return send(res, 200, this.roomFiles);
    }
    if (
      req.method === "POST" &&
      parts[1] === "tasks" &&
      parts[3] === "room-files" &&
      parts[4] === "read" &&
      parts.length === 5
    ) {
      const t = this.tasks.get(parts[2]!);
      if (!t || t.status !== "running") return send(res, 409, { detail: "task is no longer active" });
      const b = (await body(req)) ?? {};
      this.roomFileReads.push({ task: parts[2]!, body: b });
      return send(res, 200, {
        artifact_id: b.artifact_id,
        name: "Indenture.pdf",
        kind: "pdf",
        page_count: 1000,
        text_state: "ready",
        error: "",
        notice: "",
        total_sections: 1000,
        next_section: null,
        chunks: [
          {
            id: `${b.artifact_id}#${(b.page ?? 1) - 1}`,
            page: b.page ?? 1,
            ord: (b.page ?? 1) - 1,
            heading: b.sheet ? `Sheet: ${b.sheet} · rows 1-2` : `Page ${b.page ?? 1}`,
            text: `Page ${b.page ?? 1}: Leverage shall not exceed 4.50 to 1.00.`,
          },
        ],
      });
    }
    if (
      req.method === "POST" &&
      parts[1] === "tasks" &&
      parts[3] === "room-files" &&
      parts[4] === "search" &&
      parts.length === 5
    ) {
      const t = this.tasks.get(parts[2]!);
      if (!t || t.status !== "running") return send(res, 409, { detail: "task is no longer active" });
      const b = (await body(req)) ?? {};
      this.roomFileSearches.push({ task: parts[2]!, body: b });
      return send(res, 200, { items: [] });
    }
    if (req.method === "POST" && parts[1] === "tasks" && parts[3] === "conclave" && parts.length === 5) {
      const t = this.tasks.get(parts[2]!);
      if (!t || t.status !== "running") return send(res, 409, { detail: "task is no longer active" });
      this.platformCalls.push({ task: parts[2]!, action: parts[4]!, body: (await body(req)) ?? {} });
      if (parts[4] === "start-session") return send(res, 200, { title: "Falcon", link: "/spaces/ps_7", note: "Private." });
      if (parts[4] === "needs-me") return send(res, 403, { detail: "What is waiting for a person is private." });
      return send(res, 200, {
        items: [{ id: "msg_9", kind: "answer", title: "Falcon", excerpt: "4.4x", room: "Falcon", link: "/spaces/sp_2/messages/msg_9" }],
        more: false,
        incomplete: false,
        problems: [],
        scope: "Searched everything this person can open in Conclave.",
      });
    }
    if (
      req.method === "POST" &&
      parts[1] === "tasks" &&
      parts[3] === "grids" &&
      (parts[4] === "list" || parts[4] === "read") &&
      parts.length === 5
    ) {
      const t = this.tasks.get(parts[2]!);
      if (!t || t.status !== "running") return send(res, 409, { detail: "task is no longer active" });
      const b = (await body(req)) ?? {};
      this.gridCalls.push({ task: parts[2]!, action: parts[4]!, body: b });
      if (parts[4] === "list") {
        return send(res, 200, {
          items: [
            {
              id: "grd_1",
              title: "Loan review",
              questions: ["Leverage", "Governing law"],
              files: 12,
              files_done: 12,
              flagged: 2,
            },
          ],
        });
      }
      return send(res, 200, {
        id: "grd_1#abc1234567",
        grid_id: b.grid_id ?? "grd_1",
        title: "Loan review",
        files_matching: 1,
        still_running: false,
        items: [
          {
            file: "Loan A.pdf",
            artifact_id: "art_1",
            answers: [{ question: "Leverage", answer: "4.5x", where: "p. 12", confidence: "high" }],
          },
        ],
      });
    }
    if (
      req.method === "GET" &&
      parts[1] === "approvals" &&
      parts.length === 3
    ) {
      return send(res, 200, {
        approval_id: parts[2],
        task_id: "",
        status: this.approvals.get(parts[2]!) ?? "pending",
        approver: "ana",
      });
    }
    if (parts[1] === "tasks" && parts[3] === "monitors") {
      const b = req.method === "POST" ? await body(req) : undefined;
      this.monitorCalls.push({ method: req.method!, path: url.pathname, body: b });
      const reply = this.monitorReplies.shift() ?? {
        status: 201,
        data: { monitor_id: "mon_1", name: b?.name ?? "", state: "watching", link: "/monitors/mon_1", needs_confirmation: false },
      };
      return send(res, reply.status, reply.data);
    }
    if (req.method === "GET" && parts[1] === "tasks" && parts.length === 3) {
      const t = this.tasks.get(parts[2]!);
      return t ? send(res, 200, t) : send(res, 404, {});
    }
    if (
      req.method === "POST" &&
      parts[1] === "tasks" &&
      parts[3] === "memories" &&
      parts[4] === "context"
    ) {
      if (!this.memoryContextPack) return send(res, 404, { detail: "no autonomous memory pack" });
      this.memoriesAsked.push(parts[2]!);
      return send(res, 200, this.memoryContextPack);
    }
    if (
      req.method === "GET" &&
      parts[1] === "tasks" &&
      parts[3] === "memories" &&
      parts[4] === "corrections"
    ) {
      return send(res, 200, {
        corrections: this.liveCorrections ?? this.memoryContextPack?.standing_corrections ?? [],
      });
    }
    if (
      req.method === "POST" &&
      parts[1] === "tasks" &&
      parts[3] === "memories" &&
      parts[4] === "search"
    ) {
      const b = await body(req);
      this.memoryToolCalls.push({ task: parts[2]!, op: "search", body: b });
      return send(res, 200, {
        memories: this.memoryContextPack?.recalled ?? [],
      });
    }
    if (
      req.method === "POST" &&
      parts[1] === "tasks" &&
      parts[3] === "memories" &&
      parts[4] === "remember"
    ) {
      const b = await body(req);
      this.memoryToolCalls.push({ task: parts[2]!, op: "remember", body: b });
      return send(res, 200, {
        memory_id: "mem_fake_new",
        scope: b?.scope ?? "session",
        kind: b?.kind ?? "correction",
        authority: "directive",
        status: "active",
        action: "created",
        quote_verified: true,
        distinct_sessions: 1,
        graduation_ready: false,
      });
    }
    if (
      req.method === "POST" &&
      parts[1] === "tasks" &&
      parts[3] === "memories" &&
      parts.length === 6 &&
      (parts[5] === "update" || parts[5] === "request-removal")
    ) {
      const b = await body(req);
      this.memoryToolCalls.push({ task: parts[2]!, op: parts[5]!, memoryId: parts[4], body: b });
      return send(res, 200,
        parts[5] === "request-removal"
          ? { removed_directly: false, request_id: "mcr_fake_1", status: "pending", untrusted_source: false, message: "queued" }
          : { memory_id: parts[4], version: 2, authority: "directive", status: "active" },
      );
    }
    if (
      req.method === "GET" &&
      parts[1] === "tasks" &&
      parts[3] === "memories" &&
      parts.length === 4
    ) {
      this.memoriesAsked.push(parts[2]!);
      const lim = Number(url.searchParams.get("limit") || "10") || 10;
      const slice = this.memories.slice(0, lim);
      return send(res, 200, {
        memories: slice,
        total_count: this.memories.length,
        truncated: this.memories.length > slice.length,
      });
    }
    if (
      req.method === "GET" &&
      parts[1] === "tasks" &&
      parts[3] === "memories" &&
      parts.length === 5
    ) {
      const m = this.memories.find((x) => x.memory_id === parts[4]);
      return m ? send(res, 200, m) : send(res, 404, { detail: "unknown memory" });
    }
    if (
      req.method === "GET" &&
      parts[1] === "tasks" &&
      parts[3] === "skills" &&
      parts.length === 4
    ) {
      this.skillsAsked.push(parts[2]!);
      return send(res, 200, this.skills);
    }
    if (
      req.method === "POST" &&
      parts[1] === "tasks" &&
      parts[3] === "skills" &&
      parts[4] === "load"
    ) {
      const b = await body(req);
      const t = this.tasks.get(parts[2]!);
      if (!t || t.status !== "running") {
        return send(res, 409, { detail: "task is no longer active" });
      }
      this.skillLoads.push({ task: parts[2]!, slug: b?.slug });
      const sk = this.skills.find((x) => x.slug === b?.slug);
      return sk ? send(res, 200, sk) : send(res, 404, { detail: "unknown skill" });
    }
    if (
      req.method === "GET" &&
      parts[1] === "tasks" &&
      parts[3] === "artifacts" &&
      parts.length === 5
    ) {
      const t = this.tasks.get(parts[2]!);
      if (!t || t.status !== "running") {
        return send(res, 409, { detail: "task is no longer active" });
      }
      const art = this.artifacts.get(parts[4]!);
      if (!art) return send(res, 404, { detail: "unknown artifact" });
      return send(res, 200, { ...art, open_comments: [], chunks: [] });
    }
    if (
      req.method === "POST" &&
      parts[1] === "tasks" &&
      parts[3] === "artifacts" &&
      parts.length === 4
    ) {
      const t = this.tasks.get(parts[2]!);
      if (!t || t.status !== "running") {
        return send(res, 409, { detail: "task is no longer active" });
      }
      const b = await body(req);
      const id = `art_${++this.n}`;
      const seriesId = b?.series_id || id;
      const prevMax = [...this.artifacts.values()]
        .filter((a) => a.series_id === seriesId)
        .reduce((mx, a) => Math.max(mx, a.version), 0);
      const rec = {
        artifact_id: id,
        series_id: seriesId,
        version: prevMax + 1,
        parent_artifact_id: b?.parent_artifact_id ?? null,
        name: b?.name || `${b?.render_mode ?? "artifact"}.json`,
        title: b?.title || "Artifact",
        kind: b?.render_mode === "chart" ? "chart" : b?.render_mode || "text",
        render_mode: b?.render_mode || "chart",
        mime_type: b?.render_mode === "chart" ? "application/vnd.conclave.chart+json" : "text/plain",
        size_bytes: String(b?.content ?? "").length,
        label_ids: [1],
        content_sha256: `sha256:fake_${this.n}`,
        inline_content: String(b?.content ?? ""),
      };
      this.artifacts.set(id, rec);
      return send(res, 201, rec);
    }
    if (
      req.method === "POST" &&
      parts[1] === "tasks" &&
      parts[3] === "artifacts" &&
      parts[5] === "revise"
    ) {
      const t = this.tasks.get(parts[2]!);
      if (!t || t.status !== "running") {
        return send(res, 409, { detail: "task is no longer active" });
      }
      const parent = this.artifacts.get(parts[4]!);
      if (!parent) return send(res, 404, { detail: "unknown artifact" });
      const b = await body(req);
      let nextContent = typeof b?.content === "string" ? b.content : parent.inline_content;
      for (const e of b?.edits ?? []) {
        if (!nextContent.includes(e.find)) {
          return send(res, 400, { detail: `edit target not found: ${e.find}` });
        }
        nextContent = nextContent.replace(e.find, e.replace);
      }
      const id = `art_${++this.n}`;
      const rec = {
        ...parent,
        artifact_id: id,
        version: parent.version + 1,
        parent_artifact_id: parent.artifact_id,
        title: b?.title || parent.title,
        size_bytes: nextContent.length,
        content_sha256: `sha256:fake_${this.n}`,
        inline_content: nextContent,
      };
      this.artifacts.set(id, rec);
      return send(res, 201, rec);
    }
    if (
      req.method === "POST" &&
      parts[1] === "tasks" &&
      parts[3] === "scenarios" &&
      parts.length === 4
    ) {
      const t = this.tasks.get(parts[2]!);
      if (!t || t.status !== "running") {
        return send(res, 409, { detail: "task is no longer active" });
      }
      if (this.scenarioErrorOnce) {
        const err = this.scenarioErrorOnce;
        this.scenarioErrorOnce = null;
        return send(res, err.status, { detail: err.detail });
      }
      const b = await body(req);
      const id = `art_sc_${++this.n}`;
      const doc = (b?.document ?? {}) as Record<string, unknown>;
      const title = String(doc.title ?? "Calculator");
      const rec = {
        scenario_id: id,
        artifact_id: id,
        series_id: id,
        version: 1,
        title,
        url: `/scenarios/${id}`,
        document: doc,
        results: [{ name: "cover", label: "Interest cover", value: 3.5, text: "3.50x", tone: "good" }],
        label_ids: [11],
      };
      this.scenarios.set(id, rec);
      return send(res, 201, rec);
    }
    if (req.method === "POST" && parts[1] === "tasks" && parts[3] === "calculators" && parts[4] === "check") {
      const { text } = (await body(req)) ?? {};
      this.figureChecks.push(text);
      const ran = this.scenarioRuns.some((r) => r.slug === "fund-net-irr");
      return send(res, 200, { missing: ran || !/net irr/i.test(text) ? [] : this.missingFigures });
    }
    if (
      req.method === "GET" &&
      parts[1] === "tasks" &&
      parts[3] === "calculators" &&
      parts.length === 4
    ) {
      return send(res, 200, this.taskCalculators);
    }
    if (
      req.method === "POST" &&
      parts[1] === "tasks" &&
      parts[3] === "scenarios" &&
      parts[4] === "list"
    ) {
      return send(res, 200, {
        calculators: this.taskCalculators,
        count: this.taskCalculators.length,
        label_ids: [],
      });
    }
    if (
      req.method === "POST" &&
      parts[1] === "tasks" &&
      parts[3] === "scenarios" &&
      parts[4] === "run"
    ) {
      const b = (await body(req)) ?? {};
      this.scenarioRuns.push(b);
      return send(res, 200, {
        source: "library",
        ref_id: `clc_1@v1`,
        slug: b.slug ?? "fund-net-irr",
        scope: "division",
        version: 1,
        title: "Fund Net IRR",
        results: [{ name: "net_return", label: "Net LP return", value: 0.124, text: "12.40%", tone: "good" }],
        label_ids: [],
      });
    }
    if (
      req.method === "GET" &&
      parts[1] === "tasks" &&
      parts[3] === "scenarios" &&
      parts.length === 5
    ) {
      const rec = this.scenarios.get(parts[4]!);
      if (!rec) return send(res, 404, { detail: "calculator not found" });
      return send(res, 200, rec);
    }
    if (
      req.method === "POST" &&
      parts[1] === "tasks" &&
      parts[3] === "scenarios" &&
      parts[5] === "update"
    ) {
      const prev = this.scenarios.get(parts[4]!);
      if (!prev) return send(res, 404, { detail: "calculator not found" });
      const b = await body(req);
      const id = `art_sc_${++this.n}`;
      const nextDoc = (b?.document ?? { ...prev.document, ...(b?.title ? { title: b.title } : {}) }) as Record<
        string,
        unknown
      >;
      const rec = {
        ...prev,
        scenario_id: id,
        artifact_id: id,
        version: prev.version + 1,
        title: String(nextDoc.title ?? prev.title),
        url: `/scenarios/${id}`,
        document: nextDoc,
      };
      this.scenarios.set(id, rec);
      return send(res, 201, rec);
    }
    if (
      req.method === "GET" &&
      parts[1] === "tasks" &&
      parts[3] === "calculators" &&
      parts.length === 4
    ) {
      return send(res, 200, this.taskCalculators);
    }
    if (
      req.method === "POST" &&
      parts[1] === "tasks" &&
      parts[3] === "scenarios" &&
      parts[4] === "list"
    ) {
      return send(res, 200, {
        calculators: this.taskCalculators,
        count: this.taskCalculators.length,
        label_ids: [],
      });
    }
    if (
      req.method === "POST" &&
      parts[1] === "tasks" &&
      parts[3] === "scenarios" &&
      parts[4] === "run"
    ) {
      const b = (await body(req)) ?? {};
      this.scenarioRuns.push(b);
      return send(res, 200, {
        source: "library",
        ref_id: `clc_1@v1`,
        slug: b.slug ?? "fund-net-irr",
        scope: "division",
        version: 1,
        title: "Fund Net IRR",
        results: [{ name: "net_return", label: "Net LP return", value: 0.124, text: "12.40%", tone: "good" }],
        label_ids: [],
      });
    }
    if (
      req.method === "GET" &&
      parts[1] === "tasks" &&
      parts[3] === "diagrams" &&
      parts.length === 4
    ) {
      const q = (url.searchParams.get("q") ?? "").toLowerCase();
      const latest = new Map<string, (typeof this.diagrams extends Map<string, infer V> ? V : never)>();
      for (const rec of this.diagrams.values()) {
        const cur = latest.get(rec.series_id);
        if (!cur || rec.version > cur.version) latest.set(rec.series_id, rec);
      }
      const matched = [...latest.values()].filter(
        (d) => !q || d.title.toLowerCase().includes(q) || d.description.toLowerCase().includes(q),
      );
      const items = matched.map((d) => ({
          diagram_id: d.diagram_id,
          series_id: d.series_id,
          version: d.version,
          title: d.title,
          description: d.description,
          node_count: d.summary.node_count,
          edge_count: d.summary.edge_count,
          url: d.url,
          created_at: new Date().toISOString(),
        }));
      const labelIds = [...new Set(matched.flatMap((d) => d.label_ids ?? []))].sort((a, b) => a - b);
      return send(res, 200, { diagrams: items, count: items.length, label_ids: labelIds });
    }
    if (
      req.method === "POST" &&
      parts[1] === "tasks" &&
      parts[3] === "diagrams" &&
      parts.length === 4
    ) {
      const t = this.tasks.get(parts[2]!);
      if (!t || t.status !== "running") {
        return send(res, 409, { detail: "task is no longer active" });
      }
      if (this.diagramErrorOnce) {
        const err = this.diagramErrorOnce;
        this.diagramErrorOnce = null;
        return send(res, err.status, { detail: err.detail });
      }
      const b = (await body(req)) ?? {};
      const id = `art_dg_${++this.n}`;
      const nodes = Array.isArray(b.nodes) ? b.nodes : [];
      const edges = Array.isArray(b.edges) ? b.edges : [];
      const rec = {
        diagram_id: id,
        artifact_id: id,
        series_id: id,
        version: 1,
        title: String(b.title ?? "Diagram"),
        description: String(b.description ?? ""),
        url: `/diagrams/${id}`,
        summary: { nodes, edges, node_count: nodes.length, edge_count: edges.length },
        label_ids: [13],
      };
      this.diagrams.set(id, rec);
      return send(res, 201, rec);
    }
    if (
      req.method === "GET" &&
      parts[1] === "tasks" &&
      parts[3] === "diagrams" &&
      parts.length === 5
    ) {
      const rec = this.diagrams.get(parts[4]!);
      if (!rec) return send(res, 404, { detail: "diagram not found" });
      return send(res, 200, rec);
    }
    if (
      req.method === "POST" &&
      parts[1] === "tasks" &&
      parts[3] === "diagrams" &&
      parts[5] === "update"
    ) {
      const prev = this.diagrams.get(parts[4]!);
      if (!prev) return send(res, 404, { detail: "diagram not found" });
      const b = (await body(req)) ?? {};
      const id = `art_dg_${++this.n}`;
      const addedNodes = Array.isArray(b.add_nodes) ? b.add_nodes : [];
      const addedEdges = Array.isArray(b.add_edges) ? b.add_edges : [];
      const nextNodes = [...prev.summary.nodes, ...addedNodes];
      const nextEdges = [...prev.summary.edges, ...addedEdges];
      const rec = {
        ...prev,
        diagram_id: id,
        artifact_id: id,
        version: prev.version + 1,
        title: String(b.title ?? prev.title),
        description: String(b.description ?? prev.description),
        url: `/diagrams/${id}`,
        summary: {
          nodes: nextNodes,
          edges: nextEdges,
          node_count: nextNodes.length,
          edge_count: nextEdges.length,
        },
      };
      this.diagrams.set(id, rec);
      return send(res, 201, rec);
    }
    if (
      req.method === "GET" &&
      parts[1] === "internal" &&
      parts[2] === "connector-user-secrets" &&
      parts.length === 4
    ) {
      const sid = decodeURIComponent(parts[3]!);
      const pid = url.searchParams.get("principal_id") ?? "";
      const tok = this.userConnectorSecrets.get(`${sid}:${pid}`);
      return send(
        res,
        200,
        tok ? { configured: true, token: tok } : { configured: false, token: "", blocked_reason: "not_connected" },
      );
    }
    if (req.method === "POST" && parts[1] === "bus-events" && parts[2] === "emit") {
      const b = (await body(req)) ?? {};
      this.emittedBusEvents.push(b);
      return send(res, 200, { ok: true, duplicate: false, bus_event_id: `bev_${++this.n}`, event_type: b.event_type });
    }
    if (parts[1] === "tasks" && parts[3] === "workflow-state") {
      if (req.method === "GET" && parts.length === 4) {
        return send(res, 200, {
          workflow_id: "wf_1",
          keys: [...this.workflowState.keys()].map((k) => ({ key: k, updated_at: new Date().toISOString() })),
        });
      }
      const key = decodeURIComponent(parts[4] ?? "");
      if (req.method === "GET" && parts.length === 5) {
        return send(
          res,
          200,
          this.workflowState.has(key)
            ? { found: true, key, value: this.workflowState.get(key) }
            : { found: false, key, value: null },
        );
      }
      if (req.method === "PUT" && parts.length === 5) {
        const b = (await body(req)) ?? {};
        this.workflowState.set(key, b.value);
        return send(res, 200, { ok: true, key, updated_at: new Date().toISOString() });
      }
      if (req.method === "DELETE" && parts.length === 5) {
        this.workflowState.delete(key);
        return send(res, 200, { ok: true, deleted: true, key });
      }
    }
    if (parts[1] === "tasks" && parts[3] === "digest") {
      if (req.method === "POST" && parts.length === 4) {
        const b = (await body(req)) ?? {};
        const item = { item_id: `dig_${++this.n}`, ...b };
        this.digestItems.push(item);
        return send(res, 200, { ok: true, item_id: item.item_id, relevance_score: Number(b.relevance_score ?? 60) });
      }
      if (req.method === "GET" && parts[4] === "feedback") {
        return send(res, 200, { feedback: [] });
      }
    }
    if (req.method === "POST" && url.pathname === "/v1/tasks/at-work") {
      const { after, limit } = (await body(req)) as { after: string; limit: number };
      const ids = [...this.tasks.values()].filter((t) => t.status === "running" && !t.parent_task_id).map((t) => t.task_id);
      return send(res, 200, { task_ids: ids.sort().filter((id) => id > after).slice(0, limit) });
    }
    if (req.method === "POST" && url.pathname === "/v1/tasks/lost") {
      const { task_ids: ids } = (await body(req)) as { task_ids: string[] };
      const ended = ids.filter((id) => this.tasks.get(id)?.status === "running");
      for (const id of ended) this.tasks.get(id)!.status = "failed";
      return send(res, 200, { ended });
    }
    if (req.method === "POST" && url.pathname === "/v1/tasks/stopped") {
      const { task_ids: ids } = (await body(req)) as { task_ids: string[] };
      const stopped = ids.filter((id) => this.tasks.get(id)?.status === "cancelled").map((id) => [id, this.stoppedAgo.get(id) ?? 0]);
      return send(res, 200, { stopped: Object.fromEntries(stopped) });
    }
    if (req.method === "POST" && parts[1] === "tasks" && parts[3] === "reopen") {
      const t = this.tasks.get(parts[2]!);
      if (!t?.parent_task_id) return send(res, 400, { detail: "only a subagent can be put back to work" });
      if (this.tasks.get(t.parent_task_id)?.status !== "running")
        return send(res, 409, { detail: "parent task is not running" });
      if (t.status === "cancelled") return send(res, 409, { detail: "this subagent was stopped" });
      t.status = "running";
      this.reopened.push(t.task_id);
      return send(res, 200, t);
    }
    if (
      req.method === "POST" &&
      parts[1] === "tasks" &&
      parts[3] === "status"
    ) {
      const { status, usage } = await body(req);
      this.statuses.push({ task: parts[2]!, status, ...(usage ? { usage } : {}) });
      const t = this.tasks.get(parts[2]!);
      if (t) t.status = status;
      return send(res, 200, {});
    }
    send(res, 404, { detail: `no route ${req.method} ${url.pathname}` });
  }
}

type ToolReply = { text: string; meta?: Record<string, unknown>; isError?: boolean };
type ToolImpl = (
  args: any,
  token: { task: string; tool: string },
) => ToolReply | Promise<ToolReply>;

/** An MCP server that checks our fake tokens name the exact tool, and returns Conclave metadata. */
export class FakeMcp {
  scenarios = new Map<
    string,
    {
      scenario_id: string;
      artifact_id: string;
      series_id: string;
      version: number;
      title: string;
      url: string;
      document: Record<string, unknown>;
      results: { name: string; label: string; value: number; text: string; tone: string }[];
      label_ids: number[];
    }
  >();
  scenarioErrorOnce: { status: number; detail: unknown } | null = null;
  taskCalculators: Array<{
    source: "library" | "room";
    calc_id?: string;
    slug?: string;
    scope: string;
    scope_label?: string;
    version: number;
    title: string;
    when_to_use?: string;
  }> = [];
  scenarioRuns: Array<Record<string, unknown>> = [];
  diagrams = new Map<
    string,
    {
      diagram_id: string;
      artifact_id: string;
      series_id: string;
      version: number;
      title: string;
      description: string;
      url: string;
      summary: {
        nodes: Record<string, unknown>[];
        edges: Record<string, unknown>[];
        node_count: number;
        edge_count: number;
      };
      label_ids: number[];
      has_unsaved_live_edits?: boolean;
    }
  >();
  diagramErrorOnce: { status: number; detail: unknown } | null = null;
  url = "";
  calls: { tool: string; task: string; args: unknown }[] = [];
  readonly name: string;
  private readonly tools: Record<
    string,
    { schema: z.ZodRawShape; impl: ToolImpl }
  >;
  private server: Server;

  constructor(
    name: string,
    tools: Record<string, { schema: z.ZodRawShape; impl: ToolImpl }>,
  ) {
    this.name = name;
    this.tools = tools;
    this.server = createServer((req, res) => void this.handle(req, res));
  }

  async start() {
    this.url = `${await listen(this.server)}/mcp`;
    return this;
  }

  stop() {
    this.server.close();
  }

  private async handle(req: IncomingMessage, res: ServerResponse) {
    const [, task, tool] = (req.headers.authorization ?? "")
      .replace("Bearer ", "")
      .split("|");
    if (!task || !tool?.startsWith(`${this.name}.`)) {
      res.writeHead(401).end();
      return;
    }
    const mcp = new McpServer({ name: this.name, version: "0" });
    for (const [name, def] of Object.entries(this.tools)) {
      mcp.registerTool(
        name,
        { description: `${this.name} ${name}`, inputSchema: def.schema },
        async (args: any) => {
          if (
            tool !== `${this.name}.${name}` &&
            !tool.endsWith(".list_files")
          ) {
            return {
              content: [{ type: "text" as const, text: "refused: wrong tool" }],
              isError: true,
            };
          }
          this.calls.push({ tool: name, task, args });
          const out = await def.impl(args, { task, tool });
          return {
            content: [{ type: "text" as const, text: out.text }],
            isError: out.isError ?? false,
            _meta: out.meta
              ? {
                  conclave: {
                    label_ids: [],
                    server: this.name,
                    epoch: 1,
                    task_id: task,
                    artifact_ids: [],
                    status: "ok",
                    approval_id: null,
                    ...out.meta,
                  },
                }
              : undefined,
          };
        },
      );
    }
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    });
    res.on("close", () => {
      void transport.close();
      void mcp.close();
    });
    await mcp.connect(transport);
    await transport.handleRequest(req, res, await body(req));
  }
}
