import type { RuntimeConfigSnapshot } from "../settings.ts";
import {
  DEFAULT_RUNTIME_CONFIG_TTL_MS,
  SINGLEFLIGHT_MIN_TIMEOUT_MS,
  withCallerTimeout,
  DEFAULT_PROVIDER_SECRET_TTL_MS,
} from "../timeouts.ts";
import { CoreApprovalCalls } from "./approvals.ts";

export class CoreSettingsCalls extends CoreApprovalCalls {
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

  invalidateProviderSecret(provider: string): void {
    this.providerSecretGen.set(provider, (this.providerSecretGen.get(provider) ?? 0) + 1);
    this.providerSecretCache.delete(provider);
    this.providerSecretInflight.delete(provider);
  }

  async runtimeConfig(
    timeoutMs = 30000,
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
        tracked.catch(() => undefined);
        this.runtimeConfigInflight = tracked;
        load = tracked;
      }
      const joined = load;
      return withCallerTimeout(joined, timeoutMs, "core GET /v1/config/runtime", () => {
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

  async getInternalProviderSecret(
    provider: "openrouter",
    timeoutMs = 30000,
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

  async getInternalConnectorSecret(
    serverId: string,
    taskId: string,
  ): Promise<{ configured: boolean; token: string; blocked_reason?: string }> {
    return this.ok(
      "GET",
      `/v1/internal/connector-secrets/${encodeURIComponent(serverId)}?task_id=${encodeURIComponent(taskId)}`,
    );
  }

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
}
