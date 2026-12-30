/** Calls to conclave-core: tasks, the credential broker, delivery and approvals. */
import { AsyncLocalStorage } from "node:async_hooks";
import { readFileSync, statSync } from "node:fs";

import { SpanKind, SpanStatusCode } from "@opentelemetry/api";

import { injectTraceHeaders, isTracingSuppressed, normalizePath, startSpan } from "./observability.ts";

type ToolApprovalHeaderCtx = { approvalId?: string; callId?: string };
const _toolApprovalStorage = new AsyncLocalStorage<ToolApprovalHeaderCtx>();

/** Propagate the active tool call's approval_id and call_id headers on outbound requests to session-svc (H1). */
export function withToolApprovalContext<T>(ctx: ToolApprovalHeaderCtx, fn: () => Promise<T>): Promise<T> {
  return _toolApprovalStorage.run(ctx, fn);
}

export type FeatureRequestRecord = {
  request_id: string;
  feature_key: string;
  feature_name?: string;
  action: string;
  desired_state: Record<string, unknown>;
  reason: string;
  requested_by: string;
  stages: Array<{
    stage: number;
    kind: string;
    id?: string;
    label?: string;
    status: string;
    decided_by?: string | null;
    decided_at?: string | null;
  }>;
  current_stage: number;
  status: "pending" | "approved" | "scheduled" | "applied" | "declined" | "expired" | "cancelled";
  created_at?: string | null;
  scheduled_for?: string | null;
  expires_at?: string | null;
  applied_at?: string | null;
  reverted_at?: string | null;
  approval_policy?: {
    reminder_hours?: number;
    ttl_hours?: number;
  };
};

export type MemoryChangeRequestRecord = {
  request_id: string;
  request_kind: "remove_active" | "upgrade_room_directive" | "publish_space" | "publish_division";
  source_memory_id?: string | null;
  source_scope: string;
  target_scope?: "space" | "division" | null;
  target_space_id?: string | null;
  target_division_id?: string | null;
  target_authority: "directive" | "data";
  target_kind?: string;
  snapshot_title?: string;
  snapshot_body?: string;
  snapshot_sha256: string;
  rationale?: string;
  requested_by?: string;
  untrusted_source?: boolean;
  stages: Array<{
    stage: number;
    kind: string;
    id?: string;
    label?: string;
    status: string;
    decided_by?: string | null;
    decided_at?: string | null;
  }>;
  current_stage: number;
  reminder_hours?: number;
  ttl_hours?: number;
  status: "pending" | "approved" | "applied" | "declined" | "expired" | "cancelled";
  decision_reason?: string | null;
  applied_memory_id?: string | null;
  applied_at?: string | null;
  created_at?: string | null;
};

export type RuntimeMemoryEntry = {
  memory_id: string;
  scope: string;
  kind: string;
  authority: "directive" | "data";
  subject_key?: string;
  title: string;
  body: string;
  created_by: string;
  created_by_name?: string;
  created_at?: string;
  truncated?: boolean;
  pinned?: boolean;
  score?: number;
};

export type TaskMemoryContextPack = {
  standing_corrections: RuntimeMemoryEntry[];
  active_directives: RuntimeMemoryEntry[];
  pinned_room_notes: RuntimeMemoryEntry[];
  directory: Array<{
    memory_id: string;
    scope: string;
    kind: string;
    authority: "directive" | "data";
    subject_key: string;
    title: string;
  }>;
  recalled: RuntimeMemoryEntry[];
  eligible_count: number;
  has_restricted_discoverable: boolean;
  autonomous_memory_enabled?: boolean;
};

export type ExtractedMemoryItem = {
  scope: "session" | "personal";
  kind: "correction" | "preference" | "procedure" | "decision" | "fact" | "reference";
  title: string;
  body: string;
  subject_key?: string;
  keywords?: string[];
  quote: string;
  source_message_id?: string;
  source_steer_id?: string;
  explicit_permanent?: boolean;
};

export type CalculatorPromotionRecord = {
  request_id: string;
  request_kind: "publish" | "update" | "enable_discovery";
  source_calc_id: string;
  source_version: number;
  target_scope: "space" | "group" | "division" | "global";
  target_slug: string;
  title: string;
  desired_agent_discoverable: boolean;
  requested_by: string;
  stages: Array<{
    stage: number;
    kind: string;
    id?: string;
    label?: string;
    status: string;
    decided_by?: string | null;
    decided_at?: string | null;
  }>;
  current_stage: number;
  reminder_hours?: number;
  ttl_hours?: number;
  status: "pending" | "approved" | "applied" | "declined" | "expired" | "cancelled";
  applied_calc_id?: string | null;
  applied_version?: number | null;
  applied_at?: string | null;
  created_at?: string | null;
};

export type TaskCalculatorCatalogItem = {
  source: "library" | "room";
  calc_id?: string;
  scenario_id?: string;
  series_id?: string;
  slug?: string;
  scope: string;
  scope_label?: string;
  version: number;
  title: string;
  description?: string;
  when_to_use?: string;
  category?: string;
  inputs?: string[];
  outputs?: string[];
  /** The figures the firm requires this calculator for. */
  required_for?: string[];
};

export type TaskSlidePackCatalogItem = {
  pack_id: string;
  slug: string;
  scope: "global" | "division" | "group" | "space" | string;
  scope_label?: string;
  name: string;
  description?: string;
  when_to_use?: string;
  tags?: string[];
  is_default?: boolean;
  is_effective_default?: boolean;
  layout_count?: number;
  sample_slide_count?: number;
  icon_count?: number;
  icon_categories?: string[];
  sample_icon_labels?: string[];
  has_logo_light?: boolean;
  has_logo_dark?: boolean;
  font_count?: number;
  version: number;
};

/** A required figure an answer states that no house calculator backs. */
export type MissingHouseFigure = {
  figure: string;
  status: "not_run" | "example" | "mismatch";
  stated?: string;
  title?: string;
  slug?: string;
};

/** One widget's answer, or why there is none. `denied`: the person may not read this source, so an old answer goes too. */
export type WidgetReadResult = { key: string; rows?: unknown[]; label_ids?: number[]; error?: string; denied?: boolean };

export type TaskRecord = {
  task_id: string;
  space_id: string;
  epoch: number;
  requested_by: string;
  agent_role: string;
  agent_version: number;
  parent_task_id: string | null;
  root_task_id: string;
  scope: string[];
  status: string;
  token_budget?: number | null;
  /** "chat", "workflow", or the feature that started this run in the background. */
  purpose?: string;
  purpose_ref?: string | null;
  /** Set on background runs: the agent must end by calling submit_result with JSON that matches this schema. */
  result_schema?: Record<string, unknown> | null;
  workflow_id?: string | null;
  workflow_instructions?: string | null;
  workflow_write_policy?: string | null;
  workflow_output_mode?: string | null;
  auto_title?: boolean;
  /** Whether this run may ask the people in its room right now. */
  can_ask?: boolean;
  /** Tool patterns disabled for this task by firm-wide or scoped feature flags. */
  disabled_feature_tools?: string[];
  /** Started by a schedule, with nobody in the conversation. */
  unattended?: boolean;
};

/** How a question to the room stands. `go_on` is false when the run can't go on without the answer it didn't get. */
export type QuestionOutcome = {
  question_id: string;
  status: "pending" | "answered" | "expired" | "withdrawn" | "cancelled";
  expires_at: string;
  question?: string;
  go_on?: boolean;
  answered_by?: string;
  answer?: string | null;
  note?: string;
};

/** A settled question whose run still has to hear about it. */
export type QuestionWake = {
  question_id: string;
  task_id: string;
  call_id: string;
  workflow_id: string;
  traceparent?: string | null;
};

/** A background run core has queued for a feature, with its task already created. */
export type LaunchSpec = {
  launch_id: string;
  task_id: string;
  prompt: string;
  model_id?: string | null;
  thinking_level?: string | null;
  budget_ms?: number | null;
  traceparent?: string | null;
};

export type PlaybookRecord = {
  playbook_id: string;
  division_id: string | null;
  space_id: string | null;
  slug: string;
  name: string;
  version: number;
  prompt_template: string;
  role: string;
  schedule_cron: string | null;
  schedule_timezone?: string;
  schedule_enabled: boolean;
  diff_threshold_pct?: number;
  updated_at?: string;
};

/** Something in core that needs a workflow until it is over. A new `rev` means it moved on. */
export type SupervisedWork = { kind: string; id: string; rev: string };

export type PlaybookTriggerResult =
  /** `busy`: the room has no place for another run right now, so it's worth asking again. */
  | { skipped: true; reason: string; busy?: boolean }
  | {
      skipped: false;
      run_id: string;
      playbook_id: string;
      task_id: string;
      space_id: string;
      epoch: number;
      prompt: string;
      role: string;
      allowed_tools: string[];
    };

/** The broker looked at this request and said no. Asking again gives the same answer. */
export class MintDenied extends Error {
  readonly reason: string;
  readonly stopped: boolean;

  constructor(reason: string, stopped: boolean) {
    super(reason);
    this.reason = reason;
    this.stopped = stopped;
  }
}

/** The broker could not answer (restarting, overloaded, our own sign-in expired). This says nothing about access. */
export class BrokerUnavailable extends Error {}

export class CoreHttpError extends Error {
  readonly status: number;
  readonly detail: unknown;

  constructor(status: number, detail: unknown, message?: string) {
    super(message ?? `core request failed (${status}): ${JSON.stringify(detail)}`);
    this.status = status;
    this.detail = detail;
  }
}

export type CoreOptions = {
  sessionUrl?: string;
  brokerUrl?: string;
  service?: string;
};

export type RuntimeConnectorConfig = {
  server_id: string;
  display_name: string;
  url: string;
  description?: string;
  instructions?: string;
  access_mode?: "read_only" | "read_write";
  auth_type?: "broker_jwt" | "bearer_secret" | "user_oauth" | "none";
  allow_shared_room_reads?: boolean;
  label_groups?: string[];
  is_public_data?: boolean;
  enabled: boolean;
  rollout_scope?: "global" | "divisions" | "spaces";
  allowed_divisions?: string[];
  allowed_spaces?: string[];
  replay_safe_tools?: string[];
  /** Admin-configured read-only tool allowlist enforced on read_only & multi-member shared OAuth connectors (P2-C1). */
  read_only_tools?: string[];
  timeout_seconds?: number;
  has_secret?: boolean;
  catalog_version?: number;
  catalog_tools?: { name: string; description?: string; inputSchema?: Record<string, unknown> }[];
};

const PROJECTED_TOKEN_TTL_MS = 5_000;
const DEFAULT_RUNTIME_CONFIG_TTL_MS = (() => {
  const raw = Number(process.env.CONCLAVE_RUNTIME_CONFIG_CACHE_TTL_MS ?? 5_000);
  return Number.isFinite(raw) && raw >= 0 ? Math.floor(raw) : 5_000;
})();
const DEFAULT_PROVIDER_SECRET_TTL_MS = (() => {
  const raw = Number(process.env.CONCLAVE_PROVIDER_SECRET_CACHE_TTL_MS ?? 30_000);
  return Number.isFinite(raw) && raw >= 0 ? Math.floor(raw) : 30_000;
})();
const SINGLEFLIGHT_MIN_TIMEOUT_MS = 30_000;

/**
 * Race a shared singleflight promise against one caller's timeout without aborting the shared fetch
 * for other concurrent callers that may have a longer timeout budget.
 */
function withCallerTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  label: string,
  onTimeout?: () => void,
): Promise<T> {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) return promise;
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      onTimeout?.();
      const err = new Error(`${label} timed out after ${timeoutMs}ms`);
      err.name = "TimeoutError";
      reject(err);
    }, timeoutMs);
    timer.unref?.();
  });
  return Promise.race([promise, timeout]).finally(() => {
    if (timer !== undefined) clearTimeout(timer);
  });
}

let projectedTokenCache:
  | { path: string; token: string; mtimeMs: number; size: number; ino: number; expiresAt: number }
  | undefined;

/** Clear the projected service-account token file cache (for tests). */
export function clearProjectedTokenCache(): void {
  projectedTokenCache = undefined;
}

function readProjectedToken(tokenPath: string): string {
  const now = Date.now();
  if (
    projectedTokenCache &&
    projectedTokenCache.path === tokenPath &&
    now < projectedTokenCache.expiresAt
  ) {
    return projectedTokenCache.token;
  }
  const st = statSync(tokenPath);
  if (
    projectedTokenCache &&
    projectedTokenCache.path === tokenPath &&
    projectedTokenCache.mtimeMs === st.mtimeMs &&
    projectedTokenCache.size === st.size &&
    projectedTokenCache.ino === st.ino
  ) {
    projectedTokenCache.expiresAt = now + PROJECTED_TOKEN_TTL_MS;
    return projectedTokenCache.token;
  }
  const token = readFileSync(tokenPath, "utf8").trim();
  projectedTokenCache = {
    path: tokenPath,
    token,
    mtimeMs: st.mtimeMs,
    size: st.size,
    ino: st.ino,
    expiresAt: now + PROJECTED_TOKEN_TTL_MS,
  };
  return token;
}

function serviceHeaders(service: string): Record<string, string> {
  const token =
    process.env.CONCLAVE_SERVICE_AUTH === "k8s"
      ? readProjectedToken(
          process.env.CONCLAVE_PROJECTED_TOKEN ?? "/var/run/secrets/conclave/token",
        )
      : (process.env.CONCLAVE_SERVICE_TOKEN ?? "dev-service-token");
  return { authorization: `Bearer ${token}`, "x-conclave-service": service };
}

export type RuntimeConfigSnapshot = {
  model_provider?: string;
  lead_model?: string;
  specialist_model?: string;
  openrouter_secret_stored?: boolean;
  max_task_runtime_seconds?: number;
  disabled_tools?: string[];
  disabled_feature_tools?: string[];
  replay_safe_tools?: string[];
  system_prompts?: Record<string, string>;
  /** Models enabled for the provider in use. Read them with `enabledModelPool`, which also covers a blank provider. */
  enabled_models?: { provider: string; id: string; name: string; note: string; base_model?: string }[];
  model_pools?: Record<string, { id: string; name: string; note: string; base_model?: string }[]>;
  max_subagent_turns?: number;
  max_concurrent_subagents?: number;
  lead_thinking_level?: string;
  subagent_thinking_level?: string;
  specialist_thinking_level?: string;
  checker_thinking_level?: string;
  extractor_thinking_level?: string;
  watcher_thinking_level?: string;
  researcher_thinking_level?: string;
  reviewer_thinking_level?: string;
  role_thinking_levels?: Record<string, string>;
  connectors?: RuntimeConnectorConfig[];
};

export class CoreClient {
  readonly sessionUrl: string;
  readonly brokerUrl: string;
  readonly service: string;
  private runtimeConfigCache?: { value: RuntimeConfigSnapshot; fetchedAt: number };
  private runtimeConfigInflight?: Promise<RuntimeConfigSnapshot | undefined>;
  private readonly providerSecretCache = new Map<
    string,
    { value: { configured: boolean; api_key: string }; fetchedAt: number }
  >();
  private readonly providerSecretInflight = new Map<
    string,
    Promise<{ configured: boolean; api_key: string }>
  >();
  private readonly providerSecretGen = new Map<string, number>();

  constructor(options: CoreOptions = {}) {
    this.sessionUrl = (
      options.sessionUrl ??
      process.env.CONCLAVE_SESSION_URL ??
      "http://localhost:8101"
    ).replace(/\/$/, "");
    this.brokerUrl = (
      options.brokerUrl ??
      process.env.CONCLAVE_BROKER_URL ??
      "http://localhost:8103"
    ).replace(/\/$/, "");
    this.service = options.service ?? "agents";
  }

  /** Clear in-memory short-TTL caches (`runtimeConfig`, `getInternalProviderSecret`). */
  clearCache(): void {
    this.runtimeConfigCache = undefined;
    for (const provider of new Set([
      ...this.providerSecretCache.keys(),
      ...this.providerSecretInflight.keys(),
    ])) {
      this.providerSecretGen.set(provider, (this.providerSecretGen.get(provider) ?? 0) + 1);
    }
    this.providerSecretCache.clear();
    this.providerSecretInflight.clear();
  }

  /** Invalidate a cached provider API key immediately (e.g. after a 401/403 auth failure following key rotation). */
  invalidateProviderSecret(provider: string): void {
    this.providerSecretGen.set(provider, (this.providerSecretGen.get(provider) ?? 0) + 1);
    this.providerSecretCache.delete(provider);
    this.providerSecretInflight.delete(provider);
  }

  headers(): Record<string, string> {
    return injectTraceHeaders(serviceHeaders(this.service));
  }

  private async request<T>(
    method: string,
    url: string,
    body?: unknown,
    timeoutMs = 30_000,
  ): Promise<{ status: number; data: T }> {
    const parsed = new URL(url);
    const normPath = normalizePath(parsed.pathname);
    const execFetch = async (span?: {
      setAttribute: (k: string, v: number) => void;
      setStatus: (s: { code: SpanStatusCode; message: string }) => void;
    }) => {
      const approvalCtx = _toolApprovalStorage.getStore();
      const approvalHeaders: Record<string, string> = {};
      if (approvalCtx?.approvalId) approvalHeaders["x-conclave-approval-id"] = approvalCtx.approvalId;
      if (approvalCtx?.callId) approvalHeaders["x-conclave-call-id"] = approvalCtx.callId;
      const r = await fetch(url, {
        method,
        headers: {
          "content-type": "application/json",
          ...(isTracingSuppressed() ? serviceHeaders(this.service) : this.headers()),
          ...approvalHeaders,
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (span) {
        span.setAttribute("http.response.status_code", r.status);
        if (r.status >= 500) {
          span.setStatus({ code: SpanStatusCode.ERROR, message: `HTTP ${r.status}` });
        }
      }
      const text = await r.text();
      let data: T;
      try {
        data = (text ? JSON.parse(text) : undefined) as T;
      } catch {
        data = { detail: text.slice(0, 500) } as unknown as T;
      }
      return { status: r.status, data };
    };
    if (isTracingSuppressed()) return execFetch();
    return startSpan(
      `HTTP ${method} ${normPath}`,
      {
        kind: SpanKind.CLIENT,
        attributes: {
          "http.request.method": method,
          "url.path": normPath,
          "server.address": parsed.hostname,
          ...(parsed.port ? { "server.port": Number(parsed.port) } : {}),
        },
        tracerName: "conclave-agents.http",
      },
      (span) => execFetch(span),
    );
  }

  private async ok<T>(
    method: string,
    path: string,
    body?: unknown,
    timeoutMs = 30_000,
  ): Promise<T> {
    const { status, data } = await this.request<T>(
      method,
      `${this.sessionUrl}${path}`,
      body,
      timeoutMs,
    );
    if (status >= 300) {
      const detail = (data as { detail?: unknown } | undefined)?.detail ?? data;
      throw new CoreHttpError(
        status,
        detail,
        `core ${method} ${path} failed: ${status} ${JSON.stringify(data)}`,
      );
    }
    return data;
  }

  createTask(
    spaceId: string,
    requestedBy: string,
    role: string,
    threadRootId?: string,
    allowedTools?: string[],
    sourceArtifactIds?: string[],
    checkAnswer?: boolean,
    sourceTaintLabelIds?: number[],
    canAsk?: boolean,
    prompt?: string,
  ): Promise<TaskRecord> {
    const body: Record<string, unknown> = {
      space_id: spaceId,
      requested_by: requestedBy,
      agent_role: role,
    };
    if (threadRootId) body.thread_root_id = threadRootId;
    if (allowedTools && allowedTools.length) body.allowed_tools = allowedTools;
    if (sourceArtifactIds && sourceArtifactIds.length)
      body.source_artifact_ids = sourceArtifactIds;
    if (sourceTaintLabelIds && sourceTaintLabelIds.length)
      body.source_taint_label_ids = sourceTaintLabelIds;
    if (checkAnswer) body.check_answer = true;
    if (canAsk) body.can_ask = true;
    if (prompt) body.prompt = prompt;
    return this.ok("POST", "/v1/tasks", body);
  }

  /** Runtime declarative approval gate: checks all enabled approval_policy rules before a tool executes (fail-closed). */
  async checkToolApproval(
    taskId: string,
    tool: string,
    args: Record<string, unknown>,
    callId?: string,
  ): Promise<{
    status: "ok" | "approval_required" | "approved" | "declined" | "blocked";
    approval_id?: string;
    reason?: string;
  }> {
    const payload: Record<string, unknown> = { task_id: taskId, tool, args };
    if (callId) payload.call_id = callId;
    const { status, data } = await this.request<{
      status?: string;
      approval_id?: string;
      reason?: string;
      detail?: unknown;
    }>("POST", `${this.sessionUrl}/v1/tasks/check-tool-approval`, payload);
    if (status < 200 || status >= 300) {
      throw new CoreHttpError(
        status,
        data?.detail ?? data,
        `core check-tool-approval failed: ${status} ${JSON.stringify(data)}`,
      );
    }
    const valid = new Set([
      "ok",
      "approval_required",
      "approved",
      "declined",
      "blocked",
    ]);
    if (!data?.status || !valid.has(data.status)) {
      throw new Error(
        `core check-tool-approval returned invalid status: ${JSON.stringify(data)}`,
      );
    }
    return {
      status: data.status as
        | "ok"
        | "approval_required"
        | "approved"
        | "declined"
        | "blocked",
      approval_id: data.approval_id,
      reason: data.reason,
    };
  }

  /** Live runtime configuration snapshot (dynamic replay-safe tools, connectors, model routing, system prompts, limits). */
  async runtimeConfig(
    timeoutMs = 30_000,
    maxAgeMs = DEFAULT_RUNTIME_CONFIG_TTL_MS,
  ): Promise<RuntimeConfigSnapshot | undefined> {
    if (
      maxAgeMs > 0 &&
      this.runtimeConfigCache &&
      Date.now() - this.runtimeConfigCache.fetchedAt < maxAgeMs
    ) {
      return this.runtimeConfigCache.value;
    }
    if (maxAgeMs > 0) {
      let load = this.runtimeConfigInflight;
      if (!load) {
        const sharedTimeoutMs = Math.max(timeoutMs, SINGLEFLIGHT_MIN_TIMEOUT_MS);
        const created = (async (): Promise<RuntimeConfigSnapshot | undefined> => {
          const { status, data } = await this.request<RuntimeConfigSnapshot>(
            "GET",
            `${this.sessionUrl}/v1/config/runtime`,
            undefined,
            sharedTimeoutMs,
          );
          if (status === 200 && data) {
            this.runtimeConfigCache = { value: data, fetchedAt: Date.now() };
            return data;
          }
          return undefined;
        })();
        const tracked = created.finally(() => {
          if (this.runtimeConfigInflight === tracked) {
            this.runtimeConfigInflight = undefined;
          }
        });
        // Prevent unhandled rejection if every caller times out before the shared fetch settles.
        tracked.catch(() => undefined);
        this.runtimeConfigInflight = tracked;
        load = tracked;
      }
      const joined = load;
      return withCallerTimeout(joined, timeoutMs, "core GET /v1/config/runtime", () => {
        // Evict stuck flight so subsequent callers open a fresh request instead of piling onto a hung one.
        if (this.runtimeConfigInflight === joined) {
          this.runtimeConfigInflight = undefined;
        }
      });
    }
    const { status, data } = await this.request<RuntimeConfigSnapshot>(
      "GET",
      `${this.sessionUrl}/v1/config/runtime`,
      undefined,
      timeoutMs,
    );
    if (status === 200 && data) {
      this.runtimeConfigCache = { value: data, fetchedAt: Date.now() };
      return data;
    }
    return undefined;
  }

  /** The approvals and jobs that core still has open. Each should have a workflow. */
  supervised(): Promise<SupervisedWork[]> {
    return this.ok("GET", "/v1/supervised");
  }

  /** Have core end whatever ran out of time in one job. Returns the seconds until the next look, or null when it's over. */
  tend(kind: string, id: string): Promise<{ again_in: number | null }> {
    return this.ok("POST", `/v1/supervised/${encodeURIComponent(kind)}/${encodeURIComponent(id)}/tend`, {});
  }

  async getFeatureRequest(requestId: string): Promise<FeatureRequestRecord> {
    return this.ok("GET", `/v1/feature-requests/${encodeURIComponent(requestId)}`);
  }

  async notifyFeatureRequest(requestId: string, reminder = false): Promise<{ notified: string[] }> {
    return this.ok("POST", `/v1/feature-requests/${encodeURIComponent(requestId)}/notify`, {
      reminder,
    });
  }

  async applyFeatureRequest(requestId: string): Promise<FeatureRequestRecord> {
    return this.ok("POST", `/v1/feature-requests/${encodeURIComponent(requestId)}/apply`, {});
  }

  async revertFeatureRequest(requestId: string): Promise<FeatureRequestRecord> {
    return this.ok("POST", `/v1/feature-requests/${encodeURIComponent(requestId)}/revert`, {});
  }

  async expireFeatureRequest(requestId: string): Promise<FeatureRequestRecord> {
    return this.ok("POST", `/v1/feature-requests/${encodeURIComponent(requestId)}/expire`, {});
  }

  async getCalculatorPromotion(requestId: string): Promise<CalculatorPromotionRecord> {
    return this.ok("GET", `/v1/internal/calculator-promotions/${encodeURIComponent(requestId)}`);
  }

  async notifyCalculatorPromotion(
    requestId: string,
    reminder = false,
  ): Promise<{ notified: string[] }> {
    return this.ok(
      "POST",
      `/v1/internal/calculator-promotions/${encodeURIComponent(requestId)}/notify`,
      { reminder },
    );
  }

  async applyCalculatorPromotion(requestId: string): Promise<CalculatorPromotionRecord> {
    return this.ok(
      "POST",
      `/v1/internal/calculator-promotions/${encodeURIComponent(requestId)}/apply`,
      {},
    );
  }

  async expireCalculatorPromotion(requestId: string): Promise<CalculatorPromotionRecord> {
    return this.ok(
      "POST",
      `/v1/internal/calculator-promotions/${encodeURIComponent(requestId)}/expire`,
      {},
    );
  }

  async getMemoryChangeRequest(requestId: string): Promise<MemoryChangeRequestRecord> {
    return this.ok("GET", `/v1/internal/memory-change-requests/${encodeURIComponent(requestId)}`);
  }

  async notifyMemoryChangeRequest(
    requestId: string,
    reminder = false,
  ): Promise<{ notified: string[] }> {
    return this.ok(
      "POST",
      `/v1/internal/memory-change-requests/${encodeURIComponent(requestId)}/notify`,
      { reminder },
    );
  }

  async applyMemoryChangeRequest(requestId: string): Promise<MemoryChangeRequestRecord> {
    return this.ok(
      "POST",
      `/v1/internal/memory-change-requests/${encodeURIComponent(requestId)}/apply`,
      {},
    );
  }

  async expireMemoryChangeRequest(requestId: string): Promise<MemoryChangeRequestRecord> {
    return this.ok(
      "POST",
      `/v1/internal/memory-change-requests/${encodeURIComponent(requestId)}/expire`,
      {},
    );
  }

  getTaskMemoryContext(taskId: string, prompt: string): Promise<TaskMemoryContextPack> {
    return this.ok("POST", `/v1/tasks/${encodeURIComponent(taskId)}/memories/context`, { prompt });
  }

  searchTaskMemories(
    taskId: string,
    body: { query?: string; scope?: string; kind?: string; limit?: number },
  ): Promise<{
    memories: Array<{
      memory_id: string;
      scope: string;
      kind: string;
      authority: "directive" | "data";
      subject_key: string;
      title: string;
      body: string;
      truncated: boolean;
      untrusted: boolean;
      score: number;
    }>;
    total_eligible: number;
  }> {
    return this.ok("POST", `/v1/tasks/${encodeURIComponent(taskId)}/memories/search`, body);
  }

  rememberTaskMemory(
    taskId: string,
    body: {
      call_id: string;
      scope: "session" | "personal";
      kind: "correction" | "preference" | "procedure" | "decision" | "fact" | "reference";
      title?: string;
      body: string;
      subject_key?: string;
      keywords?: string[];
      quote?: string;
      source_message_id?: string;
      source_steer_id?: string;
      explicit_permanent?: boolean;
    },
  ): Promise<Record<string, unknown>> {
    return this.ok("POST", `/v1/tasks/${encodeURIComponent(taskId)}/memories/remember`, body);
  }

  updateTaskMemory(
    taskId: string,
    memoryId: string,
    body: {
      call_id: string;
      title?: string;
      body: string;
      keywords?: string[];
      quote?: string;
      source_message_id?: string;
      rationale?: string;
    },
  ): Promise<Record<string, unknown>> {
    return this.ok(
      "POST",
      `/v1/tasks/${encodeURIComponent(taskId)}/memories/${encodeURIComponent(memoryId)}/update`,
      body,
    );
  }

  requestMemoryRemoval(
    taskId: string,
    memoryId: string,
    body: { call_id: string; rationale?: string },
  ): Promise<Record<string, unknown>> {
    return this.ok(
      "POST",
      `/v1/tasks/${encodeURIComponent(taskId)}/memories/${encodeURIComponent(memoryId)}/request-removal`,
      body,
    );
  }

  getMemoryExtractContext(
    taskId: string,
    timeoutMs = 5_000,
  ): Promise<{
    eligible: boolean;
    message_id?: string | null;
    prompt: string;
    steers: Array<{ message_id: string; steer_id?: string | null; text: string }>;
  }> {
    return this.ok(
      "GET",
      `/v1/tasks/${encodeURIComponent(taskId)}/memories/extract-context`,
      undefined,
      timeoutMs,
    );
  }

  ingestExtractedMemories(
    taskId: string,
    items: readonly ExtractedMemoryItem[],
    extractKey?: string,
    timeoutMs = 10_000,
  ): Promise<{ saved: Record<string, unknown>[]; skipped: number }> {
    return this.ok(
      "POST",
      `/v1/tasks/${encodeURIComponent(taskId)}/memories/extract`,
      { items, ...(extractKey ? { extract_key: extractKey } : {}) },
      timeoutMs,
    );
  }

  listTaskCorrections(taskId: string): Promise<{
    corrections: Array<{ memory_id: string; title: string; body: string; subject_key?: string }>;
  }> {
    return this.ok("GET", `/v1/tasks/${encodeURIComponent(taskId)}/memories/corrections`);
  }

  listTaskCalculators(taskId: string): Promise<TaskCalculatorCatalogItem[]> {
    return this.ok("GET", `/v1/tasks/${encodeURIComponent(taskId)}/calculators`);
  }

  /** Unlogged prompt catalog: requests `for_prompt=true` so core omits non-public-label packs (H3);
   *  labelled division/group/room packs are discovered on demand via the labeled `sandbox__office_slide_packs` tool. */
  listTaskSlidePacks(taskId: string): Promise<TaskSlidePackCatalogItem[]> {
    return this.ok("GET", `/v1/tasks/${encodeURIComponent(taskId)}/slide-packs?for_prompt=true`);
  }

  /** The required figures in this answer that didn't come from their house calculator. */
  async checkHouseFigures(taskId: string, text: string): Promise<MissingHouseFigure[]> {
    const res = await this.ok<{ missing?: MissingHouseFigure[] }>(
      "POST",
      `/v1/tasks/${encodeURIComponent(taskId)}/calculators/check`,
      { text },
    );
    return res.missing ?? [];
  }

  /** Fetch an encrypted-at-rest provider API key from conclave-core (worker-only internal route). */
  async getInternalProviderSecret(
    provider: "openrouter",
    timeoutMs = 30_000,
    maxAgeMs = DEFAULT_PROVIDER_SECRET_TTL_MS,
  ): Promise<{ configured: boolean; api_key: string }> {
    if (maxAgeMs > 0) {
      const hit = this.providerSecretCache.get(provider);
      if (hit && Date.now() - hit.fetchedAt < maxAgeMs) {
        return hit.value;
      }
      let load = this.providerSecretInflight.get(provider);
      if (!load) {
        const gen = this.providerSecretGen.get(provider) ?? 0;
        const sharedTimeoutMs = Math.max(timeoutMs, SINGLEFLIGHT_MIN_TIMEOUT_MS);
        const created = (async () => {
          const res = await this.ok<{ configured: boolean; api_key: string }>(
            "GET",
            `/v1/internal/provider-secrets/${encodeURIComponent(provider)}`,
            undefined,
            sharedTimeoutMs,
          );
          if ((this.providerSecretGen.get(provider) ?? 0) === gen) {
            if (res.configured && res.api_key) {
              this.providerSecretCache.set(provider, { value: res, fetchedAt: Date.now() });
            } else {
              this.providerSecretCache.delete(provider);
            }
          }
          return res;
        })();
        const tracked = created.finally(() => {
          if (this.providerSecretInflight.get(provider) === tracked) {
            this.providerSecretInflight.delete(provider);
          }
        });
        tracked.catch(() => undefined);
        this.providerSecretInflight.set(provider, tracked);
        load = tracked;
      }
      const joined = load;
      return withCallerTimeout(
        joined,
        timeoutMs,
        `core GET /v1/internal/provider-secrets/${provider}`,
        () => {
          if (this.providerSecretInflight.get(provider) === joined) {
            this.providerSecretInflight.delete(provider);
          }
        },
      );
    }
    const gen = this.providerSecretGen.get(provider) ?? 0;
    const res = await this.ok<{ configured: boolean; api_key: string }>(
      "GET",
      `/v1/internal/provider-secrets/${encodeURIComponent(provider)}`,
      undefined,
      timeoutMs,
    );
    if ((this.providerSecretGen.get(provider) ?? 0) === gen) {
      if (res.configured && res.api_key) {
        this.providerSecretCache.set(provider, { value: res, fetchedAt: Date.now() });
      } else {
        this.providerSecretCache.delete(provider);
      }
    }
    return res;
  }

  /** Fetch an encrypted-at-rest external MCP connector bearer secret (worker-only internal route; task_id required). */
  async getInternalConnectorSecret(
    serverId: string,
    taskId: string,
  ): Promise<{ configured: boolean; token: string; blocked_reason?: string }> {
    return this.ok(
      "GET",
      `/v1/internal/connector-secrets/${encodeURIComponent(serverId)}?task_id=${encodeURIComponent(taskId)}`,
    );
  }

  /** Screen live steer / follow-up text against room DLP & admission rules before streaming or signaling (P2-H3). */
  async screenSteer(
    taskId: string,
    author: string,
    text: string,
    mode: "steer" | "follow_up" = "steer",
    steerId?: string,
  ): Promise<{ allowed: boolean; label_ids?: number[]; message_id?: string; untrusted?: boolean }> {
    return this.ok("POST", `/v1/tasks/${encodeURIComponent(taskId)}/steer:screen`, {
      author,
      text,
      mode,
      ...(steerId ? { steer_id: steerId } : {}),
    });
  }

  /** Fetch an encrypted-at-rest per-user OAuth token for a user_oauth connector (worker-only, task-owner & shared-room guarded). */
  async getInternalConnectorUserSecret(
    serverId: string,
    taskId: string,
    principalId: string,
  ): Promise<{
    configured: boolean;
    token: string;
    tokens_by_member?: Record<string, string>;
    blocked_reason?: string;
  }> {
    return this.ok(
      "GET",
      `/v1/internal/connector-user-secrets/${encodeURIComponent(serverId)}?task_id=${encodeURIComponent(taskId)}&principal_id=${encodeURIComponent(principalId)}`,
    );
  }

  /** Emit a canonical event onto the Conclave Event Bus from a running task (enforces loop-depth & IFC labels). */
  async emitBusEvent(body: {
    task_id: string;
    event_type: string;
    subject_ref?: string;
    payload?: Record<string, unknown>;
    idempotency_key?: string;
  }): Promise<{ ok: boolean; duplicate?: boolean; bus_event_id?: string; event_type: string }> {
    return this.ok("POST", "/v1/bus-events/emit", body);
  }

  /** Record an untrusted read for a successful external custom MCP call so approval policies see the taint (F4). */
  async recordExternalRead(
    taskId: string,
    server: string,
    toolName: string,
  ): Promise<void> {
    await this.ok("POST", `/v1/tasks/${encodeURIComponent(taskId)}/reads`, {
      server,
      items: [
        {
          object_ref: `${server}.${toolName}`,
          evidence: {
            untrusted: true,
            kind: "external_mcp",
            tool: `${server}.${toolName}`,
          },
        },
      ],
    });
  }

  /** A child's scope is its role's tools within the parent's, worked out by core. */
  createChildTask(
    parentTaskId: string,
    role: string,
    opts: { title?: string; allowedTools?: string[] } = {},
  ): Promise<TaskRecord> {
    return this.ok("POST", "/v1/tasks", {
      parent_task_id: parentTaskId,
      agent_role: role,
      ...(opts.title ? { title: opts.title } : {}),
      ...(opts.allowedTools ? { allowed_tools: opts.allowedTools } : {}),
    });
  }

  getTask(taskId: string): Promise<TaskRecord> {
    return this.ok("GET", `/v1/tasks/${taskId}`);
  }

  /** Put a subagent that ended back to work for a follow-up. Its lead must still be running. */
  reopenTask(taskId: string): Promise<TaskRecord> {
    return this.ok("POST", `/v1/tasks/${taskId}/reopen`, {});
  }

  /** End a background run: its structured result (or why there is none) goes to the feature that asked for it. */
  submitResult(
    taskId: string,
    end: { result: unknown } | { error: string },
    usage?: Record<string, unknown>,
  ): Promise<{ ok: boolean; status: string; error?: string | null }> {
    return this.ok("POST", `/v1/tasks/${taskId}/result`, {
      ...end,
      ...(usage ? { usage } : {}),
    });
  }

  /** Without `queued`, only runs that can't wait: a question from Slack or Teams, or a start that got lost. */
  claimLaunches(limit: number, queued = true): Promise<LaunchSpec[]> {
    return this.ok("POST", "/v1/launches/claim", { limit, queued });
  }

  launchStarted(launchId: string): Promise<unknown> {
    return this.ok("POST", `/v1/launches/${launchId}/started`, {});
  }

  /** `refused`: trying this run for long is of no use. Otherwise core hands it out again until the outage is over. */
  launchFailed(launchId: string, error: string, refused = false): Promise<unknown> {
    return this.ok("POST", `/v1/launches/${launchId}/failed`, { error, refused });
  }

  /** Approvals decided outside the web app (Slack, Teams) whose waiting run still has to hear about it. */
  claimApprovalWakes(): Promise<string[]> {
    return this.ok("POST", "/v1/approval-wakes/claim", {});
  }

  approvalWakeDone(approvalId: string): Promise<unknown> {
    return this.ok("POST", `/v1/approval-wakes/${approvalId}/done`, {});
  }

  /** Puts a question to the room. The same call again gives back the same question. */
  askQuestion(taskId: string, callId: string, workflowId: string, question: unknown): Promise<QuestionOutcome> {
    return this.ok("POST", `/v1/tasks/${taskId}/questions`, { call_id: callId, workflow_id: workflowId, question });
  }

  questionOutcome(questionId: string): Promise<QuestionOutcome> {
    return this.ok("GET", `/v1/questions/${questionId}/outcome`);
  }

  /** Someone wrote to the run. If it waits for an answer and they may see the question, this is the answer. */
  questionMessage(taskId: string, author: string, text: string): Promise<{ closed: boolean; question_id?: string }> {
    return this.ok("POST", `/v1/tasks/${taskId}/question-message`, { author, text });
  }

  claimQuestionWakes(): Promise<QuestionWake[]> {
    return this.ok("POST", "/v1/question-wakes/claim", {});
  }

  questionWakeDone(questionId: string): Promise<unknown> {
    return this.ok("POST", `/v1/question-wakes/${questionId}/done`, {});
  }

  /** Of these runs, those that were stopped, with how many seconds ago. */
  /** Runs that should have a workflow by now, in order of their id, starting after `after`. */
  async tasksAtWork(after: string, limit: number): Promise<string[]> {
    return (await this.ok<{ task_ids: string[] }>("POST", "/v1/tasks/at-work", { after, limit })).task_ids;
  }

  /** Ends runs whose workflow is gone. Returns those that were in fact still running. */
  async endLostTasks(taskIds: string[]): Promise<string[]> {
    return (await this.ok<{ ended: string[] }>("POST", "/v1/tasks/lost", { task_ids: taskIds })).ended;
  }

  async stoppedTasks(taskIds: string[]): Promise<Record<string, number>> {
    return (await this.ok<{ stopped: Record<string, number> }>("POST", "/v1/tasks/stopped", { task_ids: taskIds })).stopped;
  }

  setStatus(
    taskId: string,
    status: "done" | "cancelled" | "failed",
    usage?: Record<string, unknown>,
  ): Promise<unknown> {
    return this.ok("POST", `/v1/tasks/${taskId}/status`, {
      status,
      ...(usage ? { usage } : {}),
    });
  }

  /** Apply a solo-LLM-generated title to an untitled personal session (never overwrites manual renames). */
  setAutoTitle(
    taskId: string,
    title: string,
    timeoutMs = 30_000,
  ): Promise<{ updated: boolean; space_id: string; name: string }> {
    return this.ok(
      "POST",
      `/v1/tasks/${encodeURIComponent(taskId)}/auto-title`,
      { title },
      timeoutMs,
    );
  }

  deliver(
    taskId: string,
    body: Record<string, unknown>,
    author: string,
    failed = false,
    usage?: Record<string, unknown>,
  ): Promise<{ delivered_to: string; space_id: string; message_id: string }> {
    return this.ok("POST", `/v1/tasks/${taskId}/deliver`, {
      body,
      author,
      ...(failed ? { failed: true } : {}),
      ...(usage ? { usage } : {}),
    });
  }

  labelSet(taskId: string): Promise<{ label_ids: number[] }> {
    return this.ok("GET", `/v1/tasks/${taskId}/label-set`);
  }

  /** Push an ephemeral live token / thinking / tool-activity / steer update (best-effort; never fails the task). */
  async pushStream(
    taskId: string,
    event: {
      kind: "token" | "thinking" | "writing" | "activity" | "steer" | "clear";
      seq?: number;
      role?: string;
      /** On a `delegate` step of the lead: the subagent's task, so its steps can be shown under it. */
      child_task_id?: string;
      /** On a `delegate` step: what the lead calls the work. */
      title?: string;
      /** When the step began and ended, as ISO times. */
      started_at?: string;
      ended_at?: string;
      text?: string;
      delta?: string;
      thinking?: string;
      reset?: boolean;
      step_id?: string;
      tool?: string;
      label?: string;
      status?: string;
      args_preview?: string;
      detail?: string;
      error?: string;
      steer_id?: string;
      author?: string;
      applied?: boolean;
      mode?: "steer" | "follow_up";
      lines?: number;
      chars?: number;
      preview?: string;
    },
  ): Promise<void> {
    try {
      await fetch(`${this.sessionUrl}/v1/tasks/${taskId}/stream`, {
        method: "POST",
        headers: { "content-type": "application/json", ...this.headers() },
        body: JSON.stringify(event),
        signal: AbortSignal.timeout(5_000),
      });
    } catch {
      // Ephemeral live streaming must never fail durable task execution.
    }
  }

  listRoomFiles(taskId: string): Promise<
    {
      artifact_id: string;
      name: string;
      kind: string;
      size_bytes: number | null;
      page_count: number | null;
      uploaded_by: string | null;
      meta?: Record<string, unknown>;
      text_state?: string;
      notice?: string;
    }[]
  > {
    return this.ok("GET", `/v1/tasks/${taskId}/room-files`);
  }

  searchRoomFiles(
    taskId: string,
    body: { query?: string; artifact_id?: string; k?: number },
  ): Promise<{ items: Record<string, unknown>[]; text_state?: string; notice?: string }> {
    return this.ok("POST", `/v1/tasks/${taskId}/room-files/search`, body);
  }

  readRoomFile(
    taskId: string,
    body: {
      artifact_id: string;
      page?: number;
      to_page?: number;
      sheet?: string;
      from_section?: number;
    },
  ): Promise<Record<string, unknown>> {
    return this.ok("POST", `/v1/tasks/${taskId}/room-files/read`, body);
  }

  async listTaskMemories(
    taskId: string,
    limit = 10,
  ): Promise<{
    memories: {
      memory_id: string;
      title: string;
      body: string;
      created_by: string;
      created_by_name?: string;
      created_at?: string;
    }[];
    total_count: number;
    truncated: boolean;
  }> {
    const raw = await this.ok<
      | {
          memories: {
            memory_id: string;
            title: string;
            body: string;
            created_by: string;
            created_by_name?: string;
            created_at?: string;
          }[];
          total_count: number;
          truncated: boolean;
        }
      | {
          memory_id: string;
          title: string;
          body: string;
          created_by: string;
          created_by_name?: string;
          created_at?: string;
        }[]
    >("GET", `/v1/tasks/${taskId}/memories?limit=${encodeURIComponent(String(limit))}`);
    if (Array.isArray(raw)) {
      return { memories: raw, total_count: raw.length, truncated: false };
    }
    return {
      memories: raw.memories ?? [],
      total_count: raw.total_count ?? (raw.memories?.length ?? 0),
      truncated: Boolean(raw.truncated),
    };
  }

  readTaskMemory(
    taskId: string,
    memoryId: string,
  ): Promise<{
    memory_id: string;
    title: string;
    body: string;
    created_by: string;
    created_by_name?: string;
    created_at?: string;
  }> {
    return this.ok(
      "GET",
      `/v1/tasks/${taskId}/memories/${encodeURIComponent(memoryId)}`,
    );
  }

  listTaskSkills(taskId: string): Promise<
    {
      skill_id: string;
      slug: string;
      scope: string;
      kind: string;
      name: string;
      description: string;
      preferred_role: string;
      tags: string[];
    }[]
  > {
    return this.ok("GET", `/v1/tasks/${taskId}/skills`);
  }

  loadTaskSkill(
    taskId: string,
    body: { slug?: string; skill_id?: string },
  ): Promise<{
    skill_id: string;
    slug: string;
    name: string;
    description: string;
    instructions: string;
    parameters?: Record<string, unknown>[];
    preferred_role: string;
  }> {
    return this.ok("POST", `/v1/tasks/${taskId}/skills/load`, body);
  }

  /** Call a feature's own core endpoint, e.g. `taskCall("t_1", "POST", "/monitors", {...})`. */
  taskCall<T = unknown>(
    taskId: string,
    method: "GET" | "POST" | "PUT" | "DELETE",
    path: string,
    body?: unknown,
  ): Promise<T> {
    return this.ok<T>(method, `/v1/tasks/${encodeURIComponent(taskId)}${path}`, body);
  }

  readTaskArtifact(
    taskId: string,
    artifactId: string,
  ): Promise<{
    artifact_id: string;
    series_id: string;
    version: number;
    title: string;
    name: string;
    render_mode: string;
    content_sha256: string;
    inline_content: string | null;
    open_comments: {
      comment_id: string;
      author: string;
      author_name?: string;
      anchor: Record<string, unknown>;
      body: string;
    }[];
    chunks: {
      chunk_id: string;
      page: number | null;
      ord: number;
      heading: string;
      text: string;
    }[];
    label_ids: number[];
  }> {
    return this.ok(
      "GET",
      `/v1/tasks/${taskId}/artifacts/${encodeURIComponent(artifactId)}`,
    );
  }

  createTaskArtifact(
    taskId: string,
    body: {
      render_mode: "chart" | "html" | "svg" | "mermaid" | "markdown";
      title: string;
      content: string;
      name?: string;
      series_id?: string;
      parent_artifact_id?: string;
      summary?: string;
    },
  ): Promise<{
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
  }> {
    return this.ok("POST", `/v1/tasks/${taskId}/artifacts`, body);
  }

  reviseTaskArtifact(
    taskId: string,
    artifactId: string,
    body: {
      edits?: { find: string; replace: string }[];
      content?: string;
      title?: string;
      summary?: string;
    },
  ): Promise<{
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
  }> {
    return this.ok(
      "POST",
      `/v1/tasks/${taskId}/artifacts/${encodeURIComponent(artifactId)}/revise`,
      body,
    );
  }

  listTaskHistory(
    taskId: string,
    limit = 24,
  ): Promise<{
    turns: {
      message_id: string;
      role: "user" | "assistant";
      author: string;
      author_name: string;
      text: string;
      created_at: string;
      /** True when this turn was authored directly by the requesting user (non-bridged). */
      trusted_requester?: boolean;
      /** True when this turn was a mid-run steer or follow-up. */
      is_steer?: boolean;
      /** Said to the people in the room rather than to the agent. */
      to_people?: boolean;
    }[];
    truncated: boolean;
    /** True when earlier messages exist in this thread that the task cannot read (never reveals who joined or topics). */
    earlier_messages_hidden?: boolean;
  }> {
    return this.ok(
      "GET",
      `/v1/tasks/${taskId}/history?limit=${Math.max(1, Math.min(limit, 32))}`,
    );
  }

  getApproval(approvalId: string): Promise<{
    approval_id: string;
    task_id: string;
    status: string;
    approver: string;
    traceparent?: string | null;
  }> {
    return this.ok("GET", `/v1/approvals/${approvalId}`);
  }

  postMessage(
    spaceId: string,
    body: Record<string, unknown>,
    author: string,
    kind: string,
    taskId?: string,
  ): Promise<unknown> {
    return this.ok("POST", `/v1/spaces/${spaceId}/messages`, {
      author,
      kind,
      body,
      task_id: taskId,
    });
  }

  listPlaybooks(): Promise<PlaybookRecord[]> {
    return this.ok("GET", "/v1/playbooks");
  }

  triggerPlaybook(
    playbookId: string,
    opts: {
      triggerKind?: "scheduled" | "manual";
      triggeredBy?: string;
      spaceId?: string;
      input?: string;
      idempotencyKey?: string;
    } = {},
  ): Promise<PlaybookTriggerResult> {
    return this.ok("POST", `/v1/playbooks/${playbookId}/trigger`, {
      trigger_kind: opts.triggerKind ?? "scheduled",
      triggered_by: opts.triggeredBy,
      space_id: opts.spaceId,
      input: opts.input ?? "",
      ...(opts.idempotencyKey ? { idempotency_key: opts.idempotencyKey } : {}),
    });
  }

  /** Fetch the canonical core-served agent feature tool manifest (short timeout so fallback stays fast). */
  async getAgentToolsManifest(): Promise<{ version: number; tools: Record<string, unknown>[] }> {
    return this.ok("GET", "/v1/agent-tools/manifest", undefined, 5_000);
  }

  /** Which of a person's widgets are due, and the task to read them with. No task means that nothing is due. */
  beginWidgetReads(ask: { viewer: string; widget_ids?: string[]; force?: boolean; preview?: unknown }) {
    return this.ok<{
      task_id: string | null;
      reads: { key: string; server: string; tool: string; args: Record<string, unknown> }[];
    }>("POST", "/v1/widget-reads", ask);
  }

  /** Hand in what the widgets' reads brought back, and end their task. */
  endWidgetReads(taskId: string, results: WidgetReadResult[]) {
    return this.ok<{ ok: boolean }>("POST", `/v1/widget-reads/${encodeURIComponent(taskId)}/done`, { results });
  }

  /** A 5-minute token for one tool on one server, for this task only. */
  async mint(
    taskId: string,
    tool: string,
    approvalId?: string,
    callId?: string,
    args?: Record<string, unknown>,
  ): Promise<string> {
    const payload: Record<string, unknown> = { task_id: taskId, tool };
    if (approvalId) payload.approval_id = approvalId;
    if (callId) payload.call_id = callId;
    if (args) payload.args = args;
    const { status, data } = await this.request<{
      token?: string;
      detail?: unknown;
    }>("POST", `${this.brokerUrl}/v1/task-tokens`, payload);
    if (status === 200 && data?.token) return data.token;
    const detail = data?.detail as { reason?: string } | string | undefined;
    const reason =
      typeof detail === "string"
        ? detail
        : (detail?.reason ?? `refused (${status})`);
    // Only these are the broker's own answer about this task and tool. Anything else is worth asking again.
    if (![400, 403, 404, 409].includes(status)) {
      throw new BrokerUnavailable(`the token service did not answer (${status})`);
    }
    // A stopped task can't be helped by retrying: the run should end.
    const stopped = /task is (cancelled|done|failed)|entitlement change/.test(
      reason,
    );
    throw new MintDenied(reason, stopped);
  }
}
