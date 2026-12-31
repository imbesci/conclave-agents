import { readFileSync } from "node:fs";
import type { AgentToolManifestEntry } from "./types.ts";

const VALID_METHODS = new Set(["GET", "POST", "PUT", "DELETE"]);
const TOOL_NAME_RE = /^[a-z][a-z0-9_]*\.[a-z][a-z0-9_]*$/;
const ALLOWED_REMOTE_NAMESPACES = new Set([
  "scenarios",
  "diagrams",
  "pages",
  "widgets",
  "grids",
  "conclave",
  "monitors",
  "workflow_state",
  "digest",
  "events",
  "artifacts",
  "history",
  "question_sets",
  "calculators",
  "workflows",
  "skills",
  "playbooks",
  "memory",
  "diffs",
  "comments",
  "reviews",
  "verification",
  "signoff",
  "file_sources",
  "notifications",
  "admin",
  "compliance",
]);

export const CORE_TOOL_MANIFEST: AgentToolManifestEntry[] = JSON.parse(
  readFileSync(new URL("./manifest.json", import.meta.url), "utf8"),
) as AgentToolManifestEntry[];

export const BUILTIN_MANIFEST_NAMES = new Set(CORE_TOOL_MANIFEST.map((t) => t.name));
export const BUILTIN_UNSAFE_NAMES = new Set(
  CORE_TOOL_MANIFEST.filter((t) => t.replay === "unsafe").map((t) => t.name),
);

export function isValidManifestEntry(raw: unknown): raw is AgentToolManifestEntry {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return false;
  const e = raw as Record<string, unknown>;
  return (
    typeof e.name === "string" &&
    TOOL_NAME_RE.test(e.name) &&
    ALLOWED_REMOTE_NAMESPACES.has(e.name.split(".")[0]!) &&
    typeof e.description === "string" &&
    e.description.length > 0 &&
    (e.description_if === undefined ||
      (Array.isArray(e.description_if) &&
        e.description_if.every(
          (w) => typeof w?.tool === "string" && TOOL_NAME_RE.test(w.tool) && typeof w.text === "string",
        ))) &&
    (e.replay === "safe" || e.replay === "unsafe") &&
    typeof e.method === "string" &&
    VALID_METHODS.has(e.method) &&
    typeof e.path === "string" &&
    e.path.startsWith("/") &&
    Boolean(e.parameters && typeof e.parameters === "object" && !Array.isArray(e.parameters))
  );
}
