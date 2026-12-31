import type { CoreClient } from "../core/client/client.ts";
import { createLogger } from "../observability/logging.ts";
import { FEATURE_TOOLS, buildFeatureTools } from "./build.ts";
import { BUILTIN_MANIFEST_NAMES, isValidManifestEntry } from "./manifest.ts";
import type { FeatureTool } from "./types.ts";

export const toolsLog = createLogger("conclave.harness.tools");
const MANIFEST_TTL_MS = 5 * 60000;
const manifestCache = new Map<string, { tools: FeatureTool[]; expiresAt: number }>();
const inflightLoads = new Map<string, Promise<FeatureTool[]>>();

export function clearFeatureToolCache(): void {
  manifestCache.clear();
  inflightLoads.clear();
}
function withLocalTestTools(tools: FeatureTool[]): FeatureTool[] {
  const names = new Set(tools.map((t) => t.name));
  const extras = FEATURE_TOOLS.filter((t) => !BUILTIN_MANIFEST_NAMES.has(t.name) && !names.has(t.name));
  return extras.length ? [...tools, ...extras] : tools;
}

export async function loadFeatureTools(core: CoreClient): Promise<FeatureTool[]> {
  const key = core.sessionUrl;
  const now = Date.now();
  const hit = manifestCache.get(key);
  if (hit && hit.expiresAt > now) return withLocalTestTools(hit.tools);
  const inflight = inflightLoads.get(key);
  if (inflight) return withLocalTestTools(await inflight);

  const pending = (async (): Promise<FeatureTool[]> => {
    await Promise.resolve();
    try {
      const manifest = await core.getAgentToolsManifest?.();
      if (
        manifest &&
        manifest.version === 1 &&
        Array.isArray(manifest.tools) &&
        manifest.tools.length > 0 &&
        manifest.tools.every(isValidManifestEntry)
      ) {
        const compiled = buildFeatureTools(manifest.tools);
        manifestCache.set(key, { tools: compiled, expiresAt: Date.now() + MANIFEST_TTL_MS });
        return compiled;
      }
      if (manifest !== undefined) {
        toolsLog.warn("invalid /v1/agent-tools/manifest response; using built-in fallback", {
          event: "tools.manifest_invalid",
        });
      }
    } catch (err) {
      toolsLog.warn(`failed to fetch /v1/agent-tools/manifest from ${key}; using built-in fallback`, {
        event: "tools.manifest_fetch_failed",
        error: err,
      });
    } finally {
      inflightLoads.delete(key);
    }
    return FEATURE_TOOLS;
  })();

  inflightLoads.set(key, pending);
  return withLocalTestTools(await pending);
}
