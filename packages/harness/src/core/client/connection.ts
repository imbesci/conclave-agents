import { SpanKind, SpanStatusCode } from "@opentelemetry/api";
import { startSpan } from "../../observability/spans.ts";
import { injectTraceHeaders } from "../../observability/trace-headers.ts";
import { isTracingSuppressed } from "../../observability/tracing-state.ts";
import { normalizePath } from "../../observability/urls.ts";
import { CoreHttpError } from "../errors.ts";
import type { RuntimeConfigSnapshot, CoreOptions } from "../settings.ts";
import { serviceHeaders } from "../tokens.ts";
import { _toolApprovalStorage } from "../tool-approval-context.ts";

export class CoreConnection {
  readonly sessionUrl: string;
  readonly brokerUrl: string;
  readonly service: string;
  protected runtimeConfigCache?: { value: RuntimeConfigSnapshot; fetchedAt: number };
  protected runtimeConfigInflight?: Promise<RuntimeConfigSnapshot | undefined>;
  protected readonly providerSecretCache = new Map<
    string,
    { value: { configured: boolean; api_key: string }; fetchedAt: number }
  >();
  protected readonly providerSecretInflight = new Map<
    string,
    Promise<{ configured: boolean; api_key: string }>
  >();
  protected readonly providerSecretGen = new Map<string, number>();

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

  headers(): Record<string, string> {
    return injectTraceHeaders(serviceHeaders(this.service));
  }

  protected async request<T>(
    method: string,
    url: string,
    body?: unknown,
    timeoutMs = 30000,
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

  protected async ok<T>(method: string, path: string, body?: unknown, timeoutMs = 30000): Promise<T> {
    const { status, data } = await this.request<T>(method, `${this.sessionUrl}${path}`, body, timeoutMs);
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

  taskCall<T = unknown>(
    taskId: string,
    method: "GET" | "POST" | "PUT" | "DELETE",
    path: string,
    body?: unknown,
  ): Promise<T> {
    return this.ok<T>(method, `/v1/tasks/${encodeURIComponent(taskId)}${path}`, body);
  }
}
