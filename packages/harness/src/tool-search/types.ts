import type { ToolRegistration } from "@earendil-works/pi-durable";

export const TOOL_SEARCH = "tool_search";

export type ToolDomain = {
  description: string;
  name?: string;
  keywords?: string;
  not?: string;
  instructions?: string;
  tag?: string;
};
export type Described = Pick<ToolRegistration, "name" | "description" | "parameters">;

export type SearchOutcome = {
  load: string[];
  present: string[];
  more: string[];
  fits?: string[];
  unknown?: string[];
};
