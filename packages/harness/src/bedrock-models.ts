/**
 * Any model Amazon Bedrock's Converse call can run, also one pi-ai's catalog doesn't have: a newer model ID, or the ARN of
 * a foundation model, an inference profile, an application inference profile, a provisioned model or a custom model
 * deployment.
 *
 * pi-ai sends the ID as it is, takes the region from an ARN, and finds Claude features by the text of a model's ID and
 * name. So a model keeps the catalog's name here, never the one an admin gave it.
 */
import type { Api, Model } from "@earendil-works/pi-ai";
import type { Provider } from "@earendil-works/pi-ai/models";
import { amazonBedrockProvider } from "@earendil-works/pi-ai/providers/amazon-bedrock";

// Core (model_pool.py) and the admin page (bedrock.ts) check the same shapes.
const ID = String.raw`[a-z0-9-]+(?:\.[a-z0-9-]+)+(?::[a-z0-9]+)*`;
const ID_RE = new RegExp(`^${ID}$`);
const ARN_RE = new RegExp(
  String.raw`^arn:(?<partition>aws(?:-[a-z]+)*):bedrock:(?<region>[a-z]{2,4}(?:-[a-z]+)+-[0-9]{1,2}):` +
    `(?::foundation-model/(?<foundation>${ID})` +
    String.raw`|[0-9]{12}:(?:inference-profile/(?<profile>[A-Za-z0-9.:-]+)` +
    String.raw`|application-inference-profile/[A-Za-z0-9.:-]+|(?:provisioned-model|custom-model-deployment)/[a-z0-9]{12}))$`,
);
/** The areas a system inference profile's ID can start with. */
const AREA_RE = /^(?:us-gov|us|eu|apac|global|au|ca|jp|in)\./;

/** Dollars per million tokens for a model nobody here knows the price of. High on purpose: at 0 its runs would never reach a
 * spending cap. Admin, Platform says which models are counted this way. */
export const UNKNOWN_PRICE = { input: 15, output: 75, cacheRead: 1.5, cacheWrite: 18.75 };

/** For a model nobody here knows: no thinking, text only, and an answer length every Bedrock chat model allows. */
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

let catalog: Map<string, Model<Api>> | undefined;
let byBareId: Map<string, Model<Api>> | undefined;

export function bedrockCatalog(): Map<string, Model<Api>> {
  return (catalog ??= new Map(amazonBedrockProvider().getModels().map((m) => [m.id, m])));
}

/** A model or profile ID, or an ARN, that Bedrock's Converse call can take. AWS may still refuse it. */
export function isBedrockModelId(id: string | undefined): boolean {
  const wanted = id?.trim() ?? "";
  return wanted.length <= 200 && (ID_RE.test(wanted) || ARN_RE.test(wanted));
}

/** The model an ID or ARN stands for, or undefined when only `baseModel` could say it and it doesn't. */
function underlying(id: string, baseModel?: string): string | undefined {
  const arn = ARN_RE.exec(id)?.groups;
  return arn ? (arn.foundation ?? arn.profile ?? (baseModel?.trim() || undefined)) : id;
}

/** The catalog's entry for the same model, whichever area it is served from. */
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

/** The model to call for this ID or ARN, or undefined when it is malformed. `baseModel` is used for an ARN that names none. */
export function bedrockModel(rawId: string, baseModel?: string): Model<Api> | undefined {
  const id = rawId.trim();
  const listed = bedrockCatalog().get(id);
  if (listed) return listed;
  if (!isBedrockModelId(id)) return undefined;
  const stands = underlying(id, baseModel);
  const known = stands ? catalogued(stands) : undefined;
  const arn = ARN_RE.exec(id)?.groups;
  // Only used where no AWS region is set. It has to be the ARN's own then.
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

/** Whether the catalog has a price for the model that this ID or ARN stands for. */
export function hasBedrockPrice(id: string, baseModel?: string): boolean {
  const stands = underlying(id.trim(), baseModel);
  return Boolean(stands && catalogued(stands));
}

/** Who made the model, to group it in a list. */
export function bedrockGroup(id: string, baseModel?: string): string {
  const vendor = underlying(id, baseModel)?.replace(AREA_RE, "").split(".")[0];
  if (!vendor) return "Amazon Bedrock";
  return VENDORS[vendor] ?? vendor[0]!.toUpperCase() + vendor.slice(1);
}

/** pi-ai's Bedrock provider, and a way to add a model its catalog doesn't have. */
export function createConclaveBedrockProvider() {
  const base = amazonBedrockProvider();
  const added = new Map<string, Model<Api>>();
  const ensureModel = (id: string, baseModel?: string): Model<Api> | undefined => {
    const model = bedrockModel(id, baseModel);
    if (model && !bedrockCatalog().has(model.id)) added.set(model.id, model);
    return model;
  };
  const provider = {
    ...base,
    getModels: () => [...base.getModels(), ...added.values()],
    getAllModels: () => [...(base.getAllModels?.() ?? base.getModels()), ...added.values()],
  } as Provider<Api>;
  return { provider, ensureModel };
}
