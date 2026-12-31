const ID = String.raw`[a-z0-9-]+(?:\.[a-z0-9-]+)+(?::[a-z0-9]+)*`;
export const ID_RE = new RegExp(`^${ID}$`);
export const ARN_RE = new RegExp(
  String.raw`^arn:(?<partition>aws(?:-[a-z]+)*):bedrock:(?<region>[a-z]{2,4}(?:-[a-z]+)+-[0-9]{1,2}):` +
    `(?::foundation-model/(?<foundation>${ID})` +
    String.raw`|[0-9]{12}:(?:inference-profile/(?<profile>[A-Za-z0-9.:-]+)` +
    String.raw`|application-inference-profile/[A-Za-z0-9.:-]+|(?:provisioned-model|custom-model-deployment)/[a-z0-9]{12}))$`,
);
export const AREA_RE = /^(?:us-gov|us|eu|apac|global|au|ca|jp|in)\./;

export const UNKNOWN_PRICE = { input: 15, output: 75, cacheRead: 1.5, cacheWrite: 18.75 };
export const UNKNOWN_MODEL = {
  reasoning: false,
  input: ["text"] as ("text" | "image")[],
  cost: UNKNOWN_PRICE,
  contextWindow: 128000,
  maxTokens: 4096,
};
export const VENDORS: Record<string, string> = {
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
