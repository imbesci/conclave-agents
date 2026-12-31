import { type AgentDefinition, AGENTS } from "./agents.ts";

export function agent(role: string): AgentDefinition {
  const def = (AGENTS as Record<string, AgentDefinition>)[role];
  if (!def) throw new Error(`unknown agent role ${role}`);
  return def;
}

export function toolMatches(pattern: string, tool: string): boolean {
  if (pattern === "*") return true;
  return pattern.endsWith(".*") ? tool.startsWith(pattern.slice(0, -1)) : pattern === tool;
}

export function serversOf(def: AgentDefinition): string[] {
  return [...new Set(def.tools.filter((t) => t !== "*").map((t) => t.split(".")[0]!))];
}

export function coreDefinition(def: AgentDefinition) {
  return { role: def.role, version: def.version, tools: [...def.tools], description: def.description };
}
