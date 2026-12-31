import type { Model, Api } from "@earendil-works/pi-ai";
import { bedrockCatalog } from "./bedrock/catalog.ts";
import { openrouterCatalogMap } from "./openrouter/catalog.ts";
import type { EnabledModel } from "./types.ts";

export const CURATED_OPENROUTER: ReadonlyArray<{
  id: string;
  name: string;
  group: string;
}> = [
  { id: "anthropic/claude-opus-4.6", name: "Claude Opus 4.6", group: "Anthropic" },
  { id: "anthropic/claude-sonnet-4.6", name: "Claude Sonnet 4.6", group: "Anthropic" },
  { id: "anthropic/claude-sonnet-4.5", name: "Claude Sonnet 4.5", group: "Anthropic" },
  { id: "anthropic/claude-opus-4.5", name: "Claude Opus 4.5", group: "Anthropic" },
  { id: "anthropic/claude-haiku-4.5", name: "Claude Haiku 4.5", group: "Anthropic" },
  { id: "openai/gpt-5.4", name: "GPT-5.4", group: "OpenAI" },
  { id: "openai/gpt-5.2", name: "GPT-5.2", group: "OpenAI" },
  { id: "openai/gpt-5-mini", name: "GPT-5 Mini", group: "OpenAI" },
  { id: "openai/gpt-4.1", name: "GPT-4.1", group: "OpenAI" },
  { id: "google/gemini-3.1-pro-preview", name: "Gemini 3.1 Pro", group: "Google" },
  { id: "google/gemini-3.5-flash", name: "Gemini 3.5 Flash", group: "Google" },
  { id: "google/gemini-2.5-pro-preview", name: "Gemini 2.5 Pro", group: "Google" },
  { id: "deepseek/deepseek-r1-0528", name: "DeepSeek R1", group: "DeepSeek" },
];
export const CURATED_BEDROCK: ReadonlyArray<{
  id: string;
  name: string;
  group: string;
}> = [
  { id: "us.anthropic.claude-opus-4-6-v1", name: "Claude Opus 4.6", group: "Anthropic" },
  { id: "us.anthropic.claude-sonnet-4-6", name: "Claude Sonnet 4.6", group: "Anthropic" },
  { id: "us.anthropic.claude-sonnet-4-5-20250929-v1:0", name: "Claude Sonnet 4.5", group: "Anthropic" },
  { id: "us.anthropic.claude-opus-4-5-20251101-v1:0", name: "Claude Opus 4.5", group: "Anthropic" },
  { id: "us.anthropic.claude-haiku-4-5-20251001-v1:0", name: "Claude Haiku 4.5", group: "Anthropic" },
  { id: "amazon.nova-pro-v1:0", name: "Amazon Nova Pro", group: "Amazon" },
  { id: "amazon.nova-2-lite-v1:0", name: "Amazon Nova 2 Lite", group: "Amazon" },
];
export const SCRIPTED_MODEL: EnabledModel = {
  provider: "scripted",
  id: "planner",
  name: "Offline Demo Planner",
  note: "Scripted demo that needs no model. It is the only choice while the demo provider is on.",
};
export function curatedFor(provider: "openrouter" | "bedrock") {
  return provider === "openrouter" ? CURATED_OPENROUTER : CURATED_BEDROCK;
}
export function catalogFor(provider: "openrouter" | "bedrock"): Map<string, Model<Api>> {
  return provider === "openrouter" ? openrouterCatalogMap() : bedrockCatalog();
}
