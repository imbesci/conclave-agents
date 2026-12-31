import { createRequire } from "node:module";
import type { Api, Model } from "@earendil-works/pi-ai";
import type { Provider } from "@earendil-works/pi-ai/models";
import { amazonBedrockProvider } from "@earendil-works/pi-ai/providers/amazon-bedrock";

const ID = String.raw`[a-z0-9-]+(?:\.[a-z0-9-]+)+(?::[a-z0-9]+)*`;
const ID_RE = new RegExp(`^${ID}$`);
const ARN_RE = new RegExp(
  String.raw`^arn:(?<partition>aws(?:-[a-z]+)*):bedrock:(?<region>[a-z]{2,4}(?:-[a-z]+)+-[0-9]{1,2}):` +
    `(?::foundation-model/(?<foundation>${ID})` +
    String.raw`|[0-9]{12}:(?:inference-profile/(?<profile>[A-Za-z0-9.:-]+)` +
    String.raw`|application-inference-profile/[A-Za-z0-9.:-]+|(?:provisioned-model|custom-model-deployment)/[a-z0-9]{12}))$`,
);
const AREA_RE = /^(?:us-gov|us|eu|apac|global|au|ca|jp|in)\./;

export const UNKNOWN_PRICE = { input: 15, output: 75, cacheRead: 1.5, cacheWrite: 18.75 };

const UNKNOWN_MODEL = {
  reasoning: false,
  input: ["text"] as ("text" | "image")[],
  cost: UNKNOWN_PRICE,
  contextWindow: 128_000,
  maxTokens: 4096,
};

const VENDORS: Record<string, string> = {
  ai21: "AI21",
  deepseek: "DeepSeek",
  minimax: "MiniMax",
  moonshot: "Moonshot",
  moonshotai: "Moonshot",
  nvidia: "NVIDIA",
  openai: "OpenAI",
  xai: "xAI",
  zai: "Z.ai",
};

type AwsCredentials = {
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken?: string;
  expiration?: Date;
};

type CachedAwsCreds = {
  creds: AwsCredentials;
  refreshAt: number;
};

const AWS_CREDS_REFRESH_MARGIN_MS = 5 * 60_000;
const AWS_CREDS_FALLBACK_TTL_MS = 5 * 60_000;

let sharedAwsProvider: (() => Promise<AwsCredentials>) | null | undefined;
let cachedAwsCreds: CachedAwsCreds | undefined;
let awsCredsInflight: Promise<AwsCredentials | undefined> | undefined;

function loadSharedAwsCredentialProvider(): (() => Promise<AwsCredentials>) | null {
  if (sharedAwsProvider !== undefined) return sharedAwsProvider;
  try {
    const piAiReq = createRequire(import.meta.resolve("@earendil-works/pi-ai"));
    const mod = piAiReq("@aws-sdk/credential-provider-node") as {
      defaultProvider?: () => () => Promise<AwsCredentials>;
    };
    sharedAwsProvider = typeof mod.defaultProvider === "function" ? mod.defaultProvider() : null;
  } catch {
    sharedAwsProvider = null;
  }
  return sharedAwsProvider;
}

async function resolveCachedAmbientAwsCredentials(): Promise<AwsCredentials | undefined> {
  const provider = loadSharedAwsCredentialProvider();
  if (!provider) return undefined;
  const now = Date.now();
  if (cachedAwsCreds && now < cachedAwsCreds.refreshAt) {
    return cachedAwsCreds.creds;
  }
  if (awsCredsInflight) return awsCredsInflight;
  const run = async (): Promise<AwsCredentials | undefined> => {
    try {
      const creds = await provider();
      if (!creds?.accessKeyId || !creds?.secretAccessKey) return undefined;
      const expMs = creds.expiration instanceof Date ? creds.expiration.getTime() : undefined;
      const refreshAt =
        expMs !== undefined && Number.isFinite(expMs)
          ? Math.max(Date.now() + 5_000, expMs - AWS_CREDS_REFRESH_MARGIN_MS)
          : Date.now() + AWS_CREDS_FALLBACK_TTL_MS;
      cachedAwsCreds = { creds, refreshAt };
      return creds;
    } catch {
      cachedAwsCreds = undefined;
      return undefined;
    } finally {
      if (awsCredsInflight === pending) awsCredsInflight = undefined;
    }
  };
  const pending = run();
  awsCredsInflight = pending;
  return pending;
}

type BaseBedrockState = {
  provider: ReturnType<typeof amazonBedrockProvider>;
  models: readonly Model<Api>[];
  allModels: readonly ReturnType<
    NonNullable<ReturnType<typeof amazonBedrockProvider>["getAllModels"]>
  >[number][];
  catalog: Map<string, Model<Api>>;
};

let cachedBaseBedrock: BaseBedrockState | undefined;

function baseBedrockState(): BaseBedrockState {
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

export function createConclaveBedrockProvider() {
  const {
    provider: base,
    models: baseModels,
    allModels: baseAllModels,
    catalog: baseCatalog,
  } = baseBedrockState();
  const added = new Map<string, Model<Api>>();
  let mergedModels: readonly Model<Api>[] = baseModels;
  let mergedAllModels: readonly unknown[] = baseAllModels;

  const ensureModel = (id: string, baseModel?: string): Model<Api> | undefined => {
    const model = bedrockModel(id, baseModel);
    if (model && !baseCatalog.has(model.id)) {
      const prev = added.get(model.id);
      if (prev !== model) {
        added.set(model.id, model);
        mergedModels = [...baseModels, ...added.values()];
        mergedAllModels = [...baseAllModels, ...added.values()];
      }
    }
    return model;
  };
  const provider = {
    ...base,
    getModels: () => mergedModels,
    getAllModels: () => mergedAllModels,
  } as Provider<Api>;
  return { provider, ensureModel };
}
