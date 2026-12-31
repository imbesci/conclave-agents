import { AGENTS } from "@conclave/agent-defs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { body, listen, send } from "./http.ts";
import type {
  Task,
  FakeQuestion,
  FakeScenario,
  FakeDiagram,
  FakeMemoryPack,
  FakeArtifact,
  FakePlaybook,
  FakeSkill,
  FakeCalculator,
} from "./records.ts";

import type { CoreRoute } from "./core-request.ts";
import { routeAnswers } from "./routes/answers.ts";
import { routeDiagrams } from "./routes/diagrams.ts";
import { routeMemories } from "./routes/memories.ts";
import { routeQuestions } from "./routes/questions.ts";
import { routeRooms } from "./routes/rooms.ts";
import { routeRunLifecycle } from "./routes/run-lifecycle.ts";
import { routeRuntime } from "./routes/runtime.ts";
import { routeScenarios } from "./routes/scenarios.ts";
import { routeSkillsAndArtifacts } from "./routes/skills-and-artifacts.ts";
import { routeTasks } from "./routes/tasks.ts";
import { routeWorkflows } from "./routes/workflows.ts";

const ROUTES: CoreRoute[] = [
  routeQuestions,
  routeRuntime,
  routeTasks,
  routeAnswers,
  routeRooms,
  routeMemories,
  routeSkillsAndArtifacts,
  routeScenarios,
  routeDiagrams,
  routeWorkflows,
  routeRunLifecycle,
];

export class FakeCore {
  tasks = new Map<string, Task>();
  mints: { task: string; tool: string; approval_id?: string }[] = [];
  delivered: { task: string; body: unknown }[] = [];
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
  memoryContextPack: FakeMemoryPack | null = null;
  liveCorrections: Array<{ memory_id: string; title: string; body: string; subject_key?: string }> | null =
    null;
  memoryToolCalls: Array<{ task: string; op: string; memoryId?: string; body?: unknown }> = [];
  skills: FakeSkill[] = [];
  skillLoads: { task: string; slug?: string }[] = [];
  monitorCalls: { method: string; path: string; body?: any }[] = [];
  monitorReplies: { status: number; data: unknown }[] = [];
  artifacts = new Map<string, FakeArtifact>();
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
  roomBusyTimes = 0;
  jobs = new Map<string, number>();
  playbooks = new Map<string, FakePlaybook>();
  scenarios = new Map<string, FakeScenario>();
  scenarioErrorOnce: { status: number; detail: unknown } | null = null;
  figureChecks: string[] = [];
  missingFigures: Record<string, unknown>[] = [];
  taskCalculators: Array<FakeCalculator> = [];
  scenarioRuns: Array<Record<string, unknown>> = [];
  diagrams = new Map<string, FakeDiagram>();
  diagramErrorOnce: { status: number; detail: unknown } | null = null;
  url = "";
  private server = createServer((req, res) => void this.handle(req, res));
  n = 0;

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

  settle(q: FakeQuestion, status: string, settled: Record<string, unknown> = {}) {
    q.status = status;
    q.settled = { question: q.question.question, go_on: true, note: "Go on.", ...settled };
    this.questionWakes.push(q);
  }

  private async handle(req: IncomingMessage, res: ServerResponse) {
    const url = new URL(req.url!, "http://x");
    const parts = url.pathname.split("/").filter(Boolean);
    const broken = this.failNext.get(`${req.method} ${parts.at(-1)}`);
    if (broken && broken.times-- > 0) {
      await body(req);
      return send(res, broken.status, { detail: broken.detail ?? "broken for a test" });
    }
    for (const route of ROUTES) if (await route(this, { req, res, url, parts })) return;
    send(res, 404, { detail: `no route ${req.method} ${url.pathname}` });
  }
}
