/**
 * The agents API, called by conclave-edge:
 *   POST /v1/runs                            start a task: core task (pinned to the space's epoch) + workflow
 *   GET  /v1/runs/{taskId}                   the workflow's state, live steps and queued steers
 *   POST /v1/runs/{taskId}/cancel            stop it immediately (marks cancelled in core + cancels activity)
 *   POST /v1/runs/activity                   {task_ids}: whether each is being worked on, and its last step's time and tool
 *   POST /v1/runs/{taskId}/steer             steer a running or sleeping task
 *   POST /v1/approvals/{approvalId}/decided  route a decision (already recorded in core) to the waiting call
 *   POST /v1/questions/{questionId}/answered wake the run that asked, once core has the answer
 *   POST /v1/widgets/refresh                 read the data behind one person's widgets again, or preview one; no model
 *
 * The decision's status is read from core, never taken from the caller, so this endpoint can only wake a call, not
 * approve one.
 */
import { createHash, randomUUID } from "node:crypto";
import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import { Agent as HttpsAgent, request as httpsRequest } from "node:https";
import { readFileSync, statSync } from "node:fs";

import { type Client, ScheduleNotFoundError, WorkflowNotFoundError } from "@temporalio/client";
import { agent, chatRun, MODES } from "@conclave/agent-defs";
import {
  answerWithMessage,
  CoreClient,
  CoreHttpError,
  createLogger,
  currentTraceId,
  initTelemetry,
  isEnabledModel,
  isTaskSteerable,
  isValidThinkingLevel,
  McpBridge,
  MAX_TITLE_PROMPT_CHARS,
  type ParkStore,
  PgState,
  resolveEffectiveModelsCatalog,
  shutdownTelemetry,
  SpanKind,
  SpanStatusCode,
  startSpan,
  type SteerStore,
  type StepStore,
  type ThinkingLevel,
  traceparentForSpan,
} from "@conclave/harness";
import {
  cancel,
  listPlaybookSchedules,
  reconcilePlaybookSchedules,
  startMemoryExtract,
  startSessionTitle,
  startTask,
  state,
  steer,
  syncPlaybookSchedule,
  temporalClient,
  triggerPlaybookSchedule,
} from "@conclave/worker";

import { routeDecision, runLauncher, wakeAnswered } from "./launcher.ts";
import { runLostSweep } from "./lost-sweep.ts";
import { runScheduleSync } from "./schedule-sync.ts";
import { runStopSweep } from "./stop-sweep.ts";
import { runSupervisor } from "./supervisor.ts";
import { refreshWidgets } from "./widgets.ts";

type Deps = {
  core: CoreClient;
  temporal: Client;
  parks: ParkStore;
  steps?: StepStore;
  steers?: SteerStore;
  bridge?: Pick<McpBridge, "call">;
  checkCaller: (h: string | undefined) => Promise<boolean>;
};

async function json(req: IncomingMessage): Promise<any> {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  if (!chunks.length) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString());
  } catch {
    throw new SyntaxError("invalid JSON body");
  }
}

const apiLog = createLogger("conclave.agents.api");
const httpLog = createLogger("conclave.http");

function send(res: ServerResponse, status: number, data: unknown) {
  const hdrs: Record<string, string> = { "content-type": "application/json" };
  const tid = currentTraceId();
  if (tid) hdrs["x-trace-id"] = tid;
  const tp = res.getHeader("traceparent");
  if (typeof tp === "string") hdrs.traceparent = tp;
  res.writeHead(status, hdrs);
  res.end(JSON.stringify(data));
}

const K8S_TOKEN_CACHE_DEFAULT_TTL_MS = 30_000;
const K8S_TOKEN_CACHE_MAX_TTL_MS = 60_000;
const K8S_TOKEN_CACHE_MAX_ENTRIES = 512;
const SA_TOKEN_CACHE_TTL_MS = 5_000;

function resolveK8sTokenCacheTtlMs(env: NodeJS.ProcessEnv = process.env): number {
  const rawMs = env.CONCLAVE_K8S_TOKEN_CACHE_TTL_MS?.trim();
  if (rawMs !== undefined && rawMs !== "") {
    const parsed = Number(rawMs);
    if (Number.isFinite(parsed) && parsed >= 0) {
      return Math.min(K8S_TOKEN_CACHE_MAX_TTL_MS, Math.floor(parsed));
    }
  }
  const rawSec = env.CONCLAVE_K8S_TOKEN_CACHE_TTL?.trim();
  if (rawSec !== undefined && rawSec !== "") {
    const parsed = Number(rawSec);
    if (Number.isFinite(parsed) && parsed >= 0) {
      return Math.min(K8S_TOKEN_CACHE_MAX_TTL_MS, Math.floor(parsed * 1000));
    }
  }
  return K8S_TOKEN_CACHE_DEFAULT_TTL_MS;
}

/**
 * Extract the unverified JWT `exp` claim (ms) purely to cap cache lifetime after K8s TokenReview has verified the token.
 * NEVER trusted for authentication; returns undefined if the token is not a JWT or has no numeric `exp`.
 */
export function unverifiedJwtExpMs(token: string): number | undefined {
  const parts = token.split(".");
  if (parts.length !== 3 || !parts[1]) return undefined;
  try {
    const payload = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8")) as {
      exp?: unknown;
    };
    if (typeof payload.exp === "number" && Number.isFinite(payload.exp)) {
      return payload.exp * 1000;
    }
  } catch {
    // Non-JWT or malformed payload: ignore, fall back to configured TTL.
  }
  return undefined;
}

type FileStatSig = { mtimeMs: number; size: number; ino: number };

function sameStat(a: FileStatSig, b: FileStatSig): boolean {
  return a.mtimeMs === b.mtimeMs && a.size === b.size && a.ino === b.ino;
}

function createCachedTextFileReader(
  path: string,
  ttlMs = SA_TOKEN_CACHE_TTL_MS,
  now: () => number = Date.now,
): () => string {
  let cached: { value: string; stat: FileStatSig; expiresAt: number } | undefined;
  return () => {
    const ts = now();
    if (cached && ts < cached.expiresAt) return cached.value;
    const st = statSync(path);
    const sig: FileStatSig = { mtimeMs: st.mtimeMs, size: st.size, ino: st.ino };
    if (cached && sameStat(cached.stat, sig)) {
      cached.expiresAt = ts + ttlMs;
      return cached.value;
    }
    const value = readFileSync(path, "utf8").trim();
    cached = { value, stat: sig, expiresAt: ts + ttlMs };
    return value;
  };
}

function createReloadingCaAgent(caPath: string, drainMs = 15_000): () => HttpsAgent {
  let cached: { agent: HttpsAgent; stat: FileStatSig } | undefined;
  return () => {
    const st = statSync(caPath);
    const sig: FileStatSig = { mtimeMs: st.mtimeMs, size: st.size, ino: st.ino };
    if (cached && sameStat(cached.stat, sig)) return cached.agent;
    const ca = readFileSync(caPath);
    const agent = new HttpsAgent({ keepAlive: true, ca, maxSockets: 16 });
    const prev = cached?.agent;
    cached = { agent, stat: sig };
    if (prev) {
      // Allow in-flight TokenReview requests (5s timeout) on the old CA agent to finish before tearing down sockets.
      const t = setTimeout(() => prev.destroy(), drainMs);
      t.unref?.();
    }
    return agent;
  };
}

function k8sTokenReview(
  host: string,
  port: number,
  agent: HttpsAgent,
  ownToken: string,
  callerToken: string,
): Promise<any> {
  const body = JSON.stringify({
    apiVersion: "authentication.k8s.io/v1",
    kind: "TokenReview",
    spec: { token: callerToken, audiences: ["conclave-internal"] },
  });
  return new Promise((resolve, reject) => {
    const req = httpsRequest(
      {
        hostname: host,
        port,
        path: "/apis/authentication.k8s.io/v1/tokenreviews",
        method: "POST",
        agent,
        headers: {
          authorization: `Bearer ${ownToken}`,
          "content-type": "application/json",
          "content-length": Buffer.byteLength(body),
        },
        timeout: 5000,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c) => chunks.push(c as Buffer));
        res.on("end", () => {
          try {
            resolve(JSON.parse(Buffer.concat(chunks).toString()));
          } catch (e) {
            reject(e);
          }
        });
      },
    );
    req.on("error", reject);
    req.on("timeout", () => req.destroy(new Error("TokenReview timed out")));
    req.write(body);
    req.end();
  });
}

export type K8sCallerCheckOptions = {
  host?: string;
  port?: number;
  saDir?: string;
  allowedCallers?: Iterable<string>;
  cacheTtlMs?: number;
  maxCacheEntries?: number;
  now?: () => number;
  reviewFn?: (
    callerToken: string,
    ownToken: string,
    agent: HttpsAgent,
  ) => Promise<{
    status?: { authenticated?: boolean; user?: { username?: string } };
  }>;
};

/** Bounded verified-token TTL cache + keepAlive TLS agent + cached SA token reader for EKS TokenReview. */
export function createK8sCallerCheck(opts: K8sCallerCheckOptions = {}): (
  header: string | undefined,
) => Promise<boolean> {
  const host = opts.host ?? process.env.KUBERNETES_SERVICE_HOST!;
  const port = opts.port ?? Number(process.env.KUBERNETES_SERVICE_PORT ?? "443");
  const saDir = opts.saDir ?? "/var/run/secrets/kubernetes.io/serviceaccount";
  const now = opts.now ?? Date.now;
  const ttlMs =
    opts.cacheTtlMs !== undefined
      ? Math.max(0, Math.min(K8S_TOKEN_CACHE_MAX_TTL_MS, Math.floor(opts.cacheTtlMs)))
      : resolveK8sTokenCacheTtlMs();
  const maxEntries = Math.max(1, opts.maxCacheEntries ?? K8S_TOKEN_CACHE_MAX_ENTRIES);
  const getAgent = createReloadingCaAgent(`${saDir}/ca.crt`);
  const getOwnToken = createCachedTextFileReader(`${saDir}/token`, SA_TOKEN_CACHE_TTL_MS, now);
  const allowed = new Set(
    opts.allowedCallers ??
      (process.env.CONCLAVE_ALLOWED_CALLERS ?? "edge:conclave-edge-api")
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean),
  );
  const doReview =
    opts.reviewFn ??
    ((callerToken: string, ownToken: string, agent: HttpsAgent) =>
      k8sTokenReview(host, port, agent, ownToken, callerToken) as Promise<{
        status?: { authenticated?: boolean; user?: { username?: string } };
      }>);

  // Maps SHA-256 hex digest of verified callerToken -> expiry epoch ms. Rejections are NEVER cached.
  const cache = new Map<string, number>();

  return async (h) => {
    if (!h?.startsWith("Bearer ")) return false;
    const callerToken = h.slice(7);
    if (!callerToken) return false;

    const ts = now();
    let digest: string | undefined;
    if (ttlMs > 0) {
      digest = createHash("sha256").update(callerToken).digest("hex");
      const cachedExpiry = cache.get(digest);
      if (cachedExpiry !== undefined) {
        if (cachedExpiry > ts) {
          // Refresh LRU order.
          cache.delete(digest);
          cache.set(digest, cachedExpiry);
          return true;
        }
        cache.delete(digest);
      }
    }

    try {
      const review = await doReview(callerToken, getOwnToken(), getAgent());
      const user = review.status?.user?.username ?? "";
      const [, , ns, sa] = user.split(":");
      const ok = Boolean(review.status?.authenticated) && allowed.has(`${ns}:${sa}`);
      if (!ok) return false;

      if (ttlMs > 0 && digest) {
        const after = now();
        const jwtExpMs = unverifiedJwtExpMs(callerToken);
        const jwtCapMs = jwtExpMs !== undefined ? jwtExpMs - 1_000 : Infinity;
        const expiresAt = Math.min(after + ttlMs, jwtCapMs);
        if (expiresAt > after) {
          for (const [k, exp] of cache) {
            if (exp <= after) cache.delete(k);
          }
          while (cache.size >= maxEntries) {
            const oldest = cache.keys().next().value;
            if (oldest === undefined) break;
            cache.delete(oldest);
          }
          cache.set(digest, expiresAt);
        }
      }
      return true;
    } catch {
      return false;
    }
  };
}

/** Static token locally; Kubernetes TokenReview (audience conclave-internal, trusting cluster CA) in EKS. */
export function callerCheck(): (
  header: string | undefined,
) => Promise<boolean> {
  if (process.env.CONCLAVE_SERVICE_AUTH !== "k8s") {
    const expected = `Bearer ${process.env.CONCLAVE_SERVICE_TOKEN ?? "dev-service-token"}`;
    return async (h) => h === expected;
  }
  return createK8sCallerCheck();
}

function apiRouteTemplate(method: string, pathname: string): string {
  if (pathname === "/healthz") return "/healthz";
  if (pathname === "/v1/models" || pathname === "/v1/modes") return pathname;
  if (pathname === "/v1/runs" && method === "POST") return "/v1/runs";
  if (pathname === "/v1/runs/activity" && method === "POST") return "/v1/runs/activity";
  if (pathname === "/v1/widgets/refresh" && method === "POST") return pathname;
  if (pathname === "/v1/schedules" && method === "GET") return "/v1/schedules";
  if (pathname === "/v1/schedules/sync" && method === "POST") return "/v1/schedules/sync";
  const parts = pathname.split("/").filter(Boolean);
  if (parts[0] === "v1") {
    if (parts[1] === "runs" && parts.length === 3 && method === "GET") return "/v1/runs/:task_id";
    if (parts[1] === "runs" && parts[3] === "cancel" && parts.length === 4 && method === "POST") return "/v1/runs/:task_id/cancel";
    if (parts[1] === "runs" && parts[3] === "steer" && parts.length === 4 && method === "POST") return "/v1/runs/:task_id/steer";
    if (parts[1] === "approvals" && parts[3] === "decided" && parts.length === 4 && method === "POST") return "/v1/approvals/:approval_id/decided";
    if (parts[1] === "questions" && parts[3] === "answered" && parts.length === 4 && method === "POST") return "/v1/questions/:question_id/answered";
    if (parts[1] === "schedules" && parts[3] === "trigger" && parts.length === 4 && method === "POST") return "/v1/schedules/:schedule_id/trigger";
    if (parts[1] === "playbooks" && parts[3] === "run" && parts.length === 4 && method === "POST") return "/v1/playbooks/:playbook_id/run";
  }
  return "<unmatched>";
}

export function createApi(deps: Deps) {
  initTelemetry("conclave-agents-api");
  return createServer((req, res) => {
    const method = (req.method ?? "GET").toUpperCase();
    const t0 = performance.now();
    const caller = typeof req.headers["x-conclave-service"] === "string" ? req.headers["x-conclave-service"] : undefined;

    let url: URL;
    try {
      url = new URL(req.url ?? "/", "http://x");
    } catch {
      send(res, 400, { detail: "invalid request URL" });
      return;
    }
    const route = apiRouteTemplate(method, url.pathname);

    const handle = async () => {
      try {
        if (url.pathname === "/healthz") return send(res, 200, { ok: true });
        if (!(await deps.checkCaller(req.headers.authorization)))
          return send(res, 401, { detail: "unauthenticated" });
        const parts = url.pathname.split("/").filter(Boolean);

      if (req.method === "GET" && url.pathname === "/v1/models") {
        const rtCfg = await deps.core.runtimeConfig(30_000, 0).catch(() => undefined);
        // Without the settings there is only the built-in list, which may hold models no admin enabled.
        if (!rtCfg) return send(res, 503, { detail: "Couldn't read which models are enabled. Try again in a moment." });
        return send(res, 200, resolveEffectiveModelsCatalog(rtCfg));
      }
      if (req.method === "GET" && url.pathname === "/v1/modes") {
        return send(res, 200, Object.entries(MODES).map(([id, m]) => ({ id, ...m })));
      }
      if (req.method === "POST" && url.pathname === "/v1/widgets/refresh") {
        const b = await json(req).catch(() => undefined);
        if (typeof b?.viewer !== "string" || !b.viewer) return send(res, 400, { detail: "viewer is required" });
        if (!deps.bridge) return send(res, 503, { detail: "no data source is connected" });
        const { viewer, widget_ids, force, preview } = b;
        return send(res, 200, await refreshWidgets({ core: deps.core, bridge: deps.bridge }, { viewer, widget_ids, force, preview }));
      }
      if (req.method === "POST" && url.pathname === "/v1/runs") {
        let b: any;
        try {
          b = await json(req);
        } catch {
          return send(res, 400, { detail: "invalid JSON body" });
        }
        if (!b.space_id || !b.requested_by)
          return send(res, 400, {
            detail: "space_id and requested_by are required",
          });
        const asked = b.role ?? "lead";
        const { role, mode } = chatRun(String(asked));
        try {
          agent(role);
        } catch {
          return send(res, 400, { detail: `unknown agent role ${asked}` });
        }
        let modelId: string | undefined;
        if (b.model_id !== undefined && b.model_id !== null && String(b.model_id).trim() !== "") {
          if (typeof b.model_id !== "string") {
            return send(res, 400, { detail: "model_id must be a string" });
          }
          modelId = b.model_id.trim();
        }
        let thinkingLevel: ThinkingLevel | undefined;
        if (
          b.thinking_level !== undefined &&
          b.thinking_level !== null &&
          String(b.thinking_level).trim() !== ""
        ) {
          const rawThinking = String(b.thinking_level).trim();
          if (!isValidThinkingLevel(rawThinking)) {
            return send(res, 400, {
              detail: `invalid thinking_level "${rawThinking}"`,
            });
          }
          thinkingLevel = rawThinking;
        }
        if (modelId) {
          const rtCfg = await deps.core.runtimeConfig(30_000, 0).catch(() => undefined);
          if (!rtCfg) {
            return send(res, 503, { detail: "Couldn't check which models are enabled. Try again in a moment." });
          }
          if (!isEnabledModel(modelId, rtCfg)) {
            return send(res, 400, {
              detail: `The model "${modelId}" isn't enabled here. Pick one of the models in the list, or use the default.`,
            });
          }
        }
        let sourceTaintLabelIds: number[] | undefined;
        if (b.source_taint_label_ids !== undefined && b.source_taint_label_ids !== null) {
          if (
            !Array.isArray(b.source_taint_label_ids) ||
            !b.source_taint_label_ids.every(
              (x: unknown): x is number => typeof x === "number" && Number.isSafeInteger(x) && x >= 0,
            )
          ) {
            return send(res, 400, {
              detail: "source_taint_label_ids must be an array of non-negative integers",
            });
          }
          sourceTaintLabelIds = b.source_taint_label_ids;
        }
        const promptText = String(b.prompt ?? "");
        const task = await deps.core.createTask(
          b.space_id,
          b.requested_by,
          role,
          b.thread_root_id,
          Array.isArray(b.allowed_tools) ? b.allowed_tools : undefined,
          Array.isArray(b.source_artifact_ids)
            ? b.source_artifact_ids.filter((x: unknown): x is string => typeof x === "string")
            : undefined,
          b.check_answer === true,
          sourceTaintLabelIds,
          b.can_ask === true,
          promptText || undefined,
        );
        let workflowId: string;
        try {
          workflowId = await startTask(
            deps.temporal,
            task.task_id,
            promptText,
            { modelId, thinkingLevel, mode },
          );
        } catch (err) {
          // Release concurrency slot cleanly if Temporal fails to start the workflow.
          await deps.core.setStatus(task.task_id, "failed").catch(() => undefined);
          throw err;
        }
        const rawTitlePrompt =
          typeof b.title_prompt === "string" && b.title_prompt.trim()
            ? b.title_prompt.trim()
            : promptText.trim();
        if (task.auto_title && rawTitlePrompt) {
          void startSessionTitle(deps.temporal, {
            rootTaskId: task.task_id,
            prompt: rawTitlePrompt.slice(0, MAX_TITLE_PROMPT_CHARS),
            ...(modelId ? { modelId } : {}),
          }).catch((err) => {
            apiLog.warn(`session title workflow failed to start for ${task.task_id}`, {
              event: "api.session_title_start_failed",
              fields: { task_id: task.task_id },
              error: err,
            });
          });
        }
        // M16 & N-M5: Fire non-blocking prompt-time memory extraction immediately on substantial interactive chat prompts;
        // worker fetches the canonical stored display prompt from core's extract-context (never rendered templates).
        if (!String(b.requested_by).startsWith("svc:") && promptText.trim().length >= 12) {
          void startMemoryExtract(
            deps.temporal,
            {
              rootTaskId: task.task_id,
              userText: "",
              extractKey: `prompt:${task.task_id}`,
              ...(modelId ? { modelId } : {}),
            },
            "prompt",
          ).catch(() => undefined);
        }
        return send(res, 201, {
          task_id: task.task_id,
          workflow_id: workflowId,
          epoch: task.epoch,
          ...(modelId ? { model_id: modelId } : {}),
          ...(thinkingLevel ? { thinking_level: thinkingLevel } : {}),
        });
      }
      if (req.method === "POST" && parts[1] === "runs" && parts[2] === "activity" && parts.length === 3) {
        const { task_ids: ids } = await json(req);
        if (!Array.isArray(ids) || ids.length > 500 || !ids.every((id) => typeof id === "string")) {
          return send(res, 400, { detail: "task_ids must be a list of at most 500 ids" });
        }
        return send(res, 200, { runs: deps.steps && ids.length ? await deps.steps.activity(ids) : {} });
      }
      if (req.method === "GET" && parts[1] === "runs" && parts.length === 3) {
        const taskId = parts[2]!;
        const includeWf = url.searchParams.get("workflow") !== "0";
        const [wf, steps, steers] = await Promise.all([
          includeWf ? state(deps.temporal, taskId).catch(() => null) : Promise.resolve(null),
          deps.steps ? deps.steps.listSteps(taskId) : Promise.resolve([]),
          deps.steers ? deps.steers.listSteers(taskId) : Promise.resolve([]),
        ]);
        return send(res, 200, { ...(wf ?? {}), steps, steers });
      }
      if (
        req.method === "POST" &&
        parts[1] === "runs" &&
        parts[3] === "cancel"
      ) {
        const taskId = parts[2]!;
        // Mark cancelled in core right away so broker & MCP guards refuse any further tool calls immediately.
        await deps.core.setStatus(taskId, "cancelled");
        const told = await cancel(deps.temporal, taskId).then(
          () => true,
          (err) => err instanceof WorkflowNotFoundError,
        );
        return send(res, 202, { cancelling: true, told });
      }
      if (
        req.method === "POST" &&
        parts[1] === "runs" &&
        parts[3] === "steer"
      ) {
        const taskId = parts[2]!;
        let b: any;
        try {
          b = await json(req);
        } catch {
          return send(res, 400, { detail: "invalid JSON body" });
        }
        const text = String(b.text ?? "").trim();
        const author = String(b.author ?? "").trim();
        if (!text || !author)
          return send(res, 400, { detail: "author and text are required" });
        const rawMode = String(b.mode ?? "steer").trim();
        if (rawMode !== "steer" && rawMode !== "follow_up") {
          return send(res, 400, { detail: "mode must be 'steer' or 'follow_up'" });
        }
        const mode: "steer" | "follow_up" = rawMode;
        const currentTask = await deps.core.getTask(taskId).catch(() => undefined);
        if (currentTask && currentTask.status !== "running") {
          return send(res, 409, { detail: `cannot steer task in status ${currentTask.status}` });
        }
        if (currentTask && !isTaskSteerable(currentTask)) {
          return send(res, 409, { detail: "this background run does not accept steer messages" });
        }
        const steerId = `st_${randomUUID().replace(/-/g, "").slice(0, 16)}`;
        // L3: Check if this message answers an open agent question FIRST (questions_api runs full DLP/epoch screening!)
        // so question answers are NOT persisted as duplicate kind='steer' messages in conversation history!
        const { closed, taken } =
          currentTask?.can_ask === undefined
            ? { closed: false, taken: false }
            : await answerWithMessage(deps.core, taskId, author, text).catch(() => ({ closed: false, taken: false }));
        let screened: { allowed: boolean; label_ids?: number[]; message_id?: string; untrusted?: boolean } = {
          allowed: true,
        };
        if (!taken) {
          // Screen steer text in core before persisting, streaming, or signaling Temporal (P2-H3),
          // persisting it as a first-class message so subsequent turns retain mid-run corrections.
          try {
            screened = await deps.core.screenSteer(taskId, author, text, mode, steerId);
          } catch (err) {
            if (err instanceof CoreHttpError && err.status >= 400 && err.status < 500) {
              return send(res, err.status, { detail: err.detail });
            }
            return send(res, 503, { detail: "could not verify message permissions right now" });
          }
          // Best-effort fast extraction of mid-run steer corrections (requester's own live steers only).
          if (!screened.untrusted) {
            void startMemoryExtract(
              deps.temporal,
              {
                rootTaskId: taskId,
                userText: text,
                steerId,
                extractKey: `steer:${steerId}`,
                ...(screened.message_id ? { sourceMessageId: screened.message_id } : {}),
              },
              steerId,
            ).catch(() => undefined);
          }
        }
        const record = deps.steers
          ? await deps.steers.addSteer({
              steerId,
              rootTaskId: taskId,
              author,
              text,
              mode,
              applied: taken,
            })
          : { steerId, rootTaskId: taskId, author, text, mode, applied: taken };
        void deps.core
          .pushStream(taskId, {
            kind: "steer",
            steer_id: record.steerId,
            author: record.author,
            text: record.text,
            mode,
            applied: taken,
          })
          .catch(() => undefined);
        if (!taken) await steer(deps.temporal, taskId, { steerId, author, text, mode }).catch(() => undefined);
        if (closed) await wakeAnswered(deps.core, deps.temporal, deps.parks).catch(() => undefined);
        return send(res, 202, { steered: true, steer: record, ...(closed ? { answered_question: true } : {}) });
      }
      if (
        req.method === "POST" &&
        parts[1] === "approvals" &&
        parts[3] === "decided"
      ) {
        const approvalId = parts[2]!;
        const told = await routeDecision(deps.core, deps.temporal, deps.parks, approvalId);
        if (told === "pending")
          return send(res, 409, { detail: "not decided yet" });
        if (!told.length)
          return send(res, 404, {
            detail: "nothing is waiting on this approval",
          });
        return send(res, 202, { routed: true, workflow_id: told[0] });
      }
      if (req.method === "POST" && parts[1] === "questions" && parts[3] === "answered" && parts.length === 4) {
        // Only saves the wait for the launcher's next round: whom to wake and why comes from core.
        await wakeAnswered(deps.core, deps.temporal, deps.parks);
        return send(res, 202, { routed: true });
      }
      if (req.method === "GET" && url.pathname === "/v1/schedules") {
        const idsParam = url.searchParams.get("ids");
        const filterIds = idsParam
          ? new Set(
              idsParam
                .split(",")
                .map((s) => s.trim())
                .filter(Boolean),
            )
          : undefined;
        const schedules = await listPlaybookSchedules(deps.temporal, filterIds);
        return send(res, 200, schedules);
      }
      if (req.method === "POST" && url.pathname === "/v1/schedules/sync") {
        let b: any;
        try {
          b = await json(req);
        } catch {
          return send(res, 400, { detail: "invalid JSON body" });
        }
        if (b && b.playbook_id && b.slug) {
          const synced = await syncPlaybookSchedule(deps.temporal, b);
          return send(res, 200, { synced });
        }
        const all = await reconcilePlaybookSchedules(deps.temporal, deps.core);
        return send(res, 200, { schedules: all });
      }
      if (
        req.method === "POST" &&
        parts[1] === "schedules" &&
        parts[3] === "trigger" &&
        parts.length === 4
      ) {
        const scheduleId = decodeURIComponent(parts[2]!);
        await triggerPlaybookSchedule(deps.temporal, scheduleId);
        return send(res, 202, { triggered: true, schedule_id: scheduleId });
      }
      if (
        req.method === "POST" &&
        parts[1] === "playbooks" &&
        parts[3] === "run" &&
        parts.length === 4
      ) {
        const playbookId = parts[2]!;
        let b: any;
        try {
          b = await json(req);
        } catch {
          return send(res, 400, { detail: "invalid JSON body" });
        }
        const tr = await deps.core.triggerPlaybook(playbookId, {
          triggerKind: "manual",
          triggeredBy: b.requested_by,
          spaceId: b.space_id,
          input: String(b.input ?? ""),
        });
        if (tr.skipped) {
          return send(res, 409, { detail: tr.reason });
        }
        let workflowId: string;
        try {
          workflowId = await startTask(deps.temporal, tr.task_id, tr.prompt);
        } catch (err) {
          await deps.core.setStatus(tr.task_id, "failed").catch(() => undefined);
          throw err;
        }
        return send(res, 201, {
          run_id: tr.run_id,
          task_id: tr.task_id,
          workflow_id: workflowId,
          epoch: tr.epoch,
        });
      }
      send(res, 404, { detail: "not found" });
    } catch (err) {
      if (
        err instanceof CoreHttpError &&
        [400, 403, 404, 409, 422, 429].includes(err.status)
      ) {
        return send(res, err.status, { detail: err.detail });
      }
      if (err instanceof ScheduleNotFoundError) {
        return send(res, 404, { detail: err.message });
      }
      if (err instanceof TypeError) {
        return send(res, 400, { detail: err.message });
      }
      send(res, 500, { detail: String(err) });
      }
    };

    if (url.pathname === "/healthz") {
      void handle();
      return;
    }

    void startSpan(
      `${method} ${route}`,
      {
        kind: SpanKind.SERVER,
        parentCarrier: req.headers,
        attributes: {
          "http.request.method": method,
          ...(route !== "<unmatched>" ? { "http.route": route, "url.path": route } : {}),
          ...(caller ? { "conclave.caller_service": caller } : {}),
        },
        domain: caller ? { caller_service: caller } : {},
        tracerName: "conclave-agents.api",
      },
      async (span) => {
        const tp = traceparentForSpan(span);
        if (tp) res.setHeader("traceparent", tp);
        const tid = currentTraceId();
        if (tid) res.setHeader("x-trace-id", tid);
        await handle();
        const status = res.statusCode || 200;
        span.setAttribute("http.response.status_code", status);
        if (status >= 500) span.setStatus({ code: SpanStatusCode.ERROR, message: `HTTP ${status}` });
        const durMs = Math.round((performance.now() - t0) * 100) / 100;
        const logFn = status >= 500 ? httpLog.error : status >= 400 || durMs >= 2000 ? httpLog.warn : httpLog.info;
        logFn(`${method} ${route} -> ${status} (${durMs}ms)`, {
          event: "http.request",
          http: { method, path: route, status, duration_ms: durMs },
        });
      },
    );
  });
}

if (import.meta.main) {
  initTelemetry("conclave-agents-api");
  const state_ = new PgState();
  await state_.migrate();
  const core = new CoreClient();
  const temporal = await temporalClient();
  const stopLoops = [
    runLauncher(core, temporal, state_),
    runStopSweep(core, temporal),
    runLostSweep(core, temporal),
    runSupervisor(core, temporal),
    runScheduleSync(core, temporal, state_),
  ];
  const server = createApi({
    core,
    temporal,
    parks: state_,
    steps: state_,
    steers: state_,
    bridge: new McpBridge(),
    checkCaller: callerCheck(),
  });
  const port = Number(process.env.PORT ?? 8401);
  server.listen(port, process.env.HOST ?? "127.0.0.1", () =>
    apiLog.info(`agents api listening on :${port}`, { event: "api.started", fields: { port } }),
  );
  const stop = () => {
    for (const stopLoop of stopLoops) stopLoop();
    const forceExit = setTimeout(() => process.exit(0), 5_000);
    forceExit.unref();
    server.close(() => {
      void shutdownTelemetry().finally(() => {
        clearTimeout(forceExit);
        process.exit(0);
      });
    });
  };
  process.once("SIGTERM", stop);
  process.once("SIGINT", stop);
}
