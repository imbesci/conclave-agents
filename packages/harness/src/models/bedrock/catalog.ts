import type { Model, Api } from "@earendil-works/pi-ai";
import { amazonBedrockProvider } from "@earendil-works/pi-ai/providers/amazon-bedrock";
import { resolveCachedAmbientAwsCredentials } from "./credentials.ts";
import { ID_RE, ARN_RE, AREA_RE, UNKNOWN_MODEL, VENDORS } from "./ids.ts";

type BaseBedrockState = {
  provider: ReturnType<typeof amazonBedrockProvider>;
  models: readonly Model<Api>[];
  allModels: readonly ReturnType<
    NonNullable<ReturnType<typeof amazonBedrockProvider>["getAllModels"]>
  >[number][];
  catalog: Map<string, Model<Api>>;
};
let cachedBaseBedrock: BaseBedrockState | undefined;
export function baseBedrockState(): BaseBedrockState {
  if (!cachedBaseBedrock) {
    const raw = amazonBedrockProvider();
    const baseApiKey = raw.auth.apiKey;
    const provider: ReturnType<typeof amazonBedrockProvider> = baseApiKey
      ? {
          ...raw,
          auth: {
            ...raw.auth,
            apiKey: {
              ...baseApiKey,
              resolve: async (args) => {
                const res = await baseApiKey.resolve(args);
                if (!res || (res.source !== "web identity token" && res.source !== "ECS task role")) {
                  return res;
                }
                const creds = await resolveCachedAmbientAwsCredentials();
                if (!creds) return res;
                return {
                  ...res,
                  env: {
                    ...(res.env ?? {}),
                    AWS_ACCESS_KEY_ID: creds.accessKeyId,
                    AWS_SECRET_ACCESS_KEY: creds.secretAccessKey,
                    ...(creds.sessionToken ? { AWS_SESSION_TOKEN: creds.sessionToken } : {}),
                  },
                };
              },
            },
          },
        }
      : raw;
    const models = provider.getModels();
    const allModels = provider.getAllModels ? provider.getAllModels() : models;
    const catalog = new Map(models.map((m) => [m.id, m]));
    cachedBaseBedrock = { provider, models, allModels, catalog };
  }
  return cachedBaseBedrock;
}
let byBareId: Map<string, Model<Api>> | undefined;

export function bedrockCatalog(): Map<string, Model<Api>> {
  return baseBedrockState().catalog;
}

export function isBedrockModelId(id: string | undefined): boolean {
  const wanted = id?.trim() ?? "";
  return wanted.length <= 200 && (ID_RE.test(wanted) || ARN_RE.test(wanted));
}
function underlying(id: string, baseModel?: string): string | undefined {
  const arn = ARN_RE.exec(id)?.groups;
  return arn ? (arn.foundation ?? arn.profile ?? (baseModel?.trim() || undefined)) : id;
}
function catalogued(id: string): Model<Api> | undefined {
  if (!byBareId) {
    byBareId = new Map();
    for (const m of bedrockCatalog().values()) {
      const bare = m.id.replace(AREA_RE, "");
      if (!byBareId.has(bare) || m.id === bare) byBareId.set(bare, m);
    }
  }
  return bedrockCatalog().get(id) ?? byBareId.get(id.replace(AREA_RE, ""));
}

export function bedrockModel(rawId: string, baseModel?: string): Model<Api> | undefined {
  const id = rawId.trim();
  const listed = bedrockCatalog().get(id);
  if (listed) return listed;
  if (!isBedrockModelId(id)) return undefined;
  const stands = underlying(id, baseModel);
  const known = stands ? catalogued(stands) : undefined;
  const arn = ARN_RE.exec(id)?.groups;
  const region = arn?.region ?? (id.startsWith("eu.") ? "eu-central-1" : "us-east-1");
  const baseUrl = `https://bedrock-runtime.${region}.amazonaws.com${arn?.partition === "aws-cn" ? ".cn" : ""}`;
  if (known) return { ...known, id, baseUrl };
  return {
    ...UNKNOWN_MODEL,
    id,
    name: stands ?? id,
    api: "bedrock-converse-stream",
    provider: "amazon-bedrock",
    baseUrl,
  } as Model<Api>;
}

export function hasBedrockPrice(id: string, baseModel?: string): boolean {
  const stands = underlying(id.trim(), baseModel);
  return Boolean(stands && catalogued(stands));
}

export function bedrockGroup(id: string, baseModel?: string): string {
  const vendor = underlying(id, baseModel)?.replace(AREA_RE, "").split(".")[0];
  if (!vendor) return "Amazon Bedrock";
  return VENDORS[vendor] ?? vendor[0]!.toUpperCase() + vendor.slice(1);
}
