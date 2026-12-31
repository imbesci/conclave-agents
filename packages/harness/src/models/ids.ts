export const DEFAULT_BEDROCK_MODEL_ID = "us.anthropic.claude-sonnet-4-5-20250929-v1:0";
export const DEFAULT_OPENROUTER_MODEL_ID = "anthropic/claude-sonnet-4.5";
export const OPENROUTER_MODEL_ID_RE = /^[A-Za-z0-9._-]+\/[A-Za-z0-9._:/+-]{1,180}$/;

export function isOpenRouterModelId(id: string | undefined): boolean {
  return Boolean(id && OPENROUTER_MODEL_ID_RE.test(id.trim()));
}
