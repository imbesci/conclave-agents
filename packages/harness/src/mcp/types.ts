export const BUILTIN_MCP_SERVERS = new Set(["store1", "docs", "crm", "actions", "sandbox"]);

export type McpTool = {
  server: string;
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
};

export type DynamicServerConfig = {
  url: string;
  timeoutMs?: number;
  authType?: "broker_jwt" | "bearer_secret" | "user_oauth" | "none";
  accessMode?: "read_only" | "read_write";
  readOnlyTools?: string[];
  bearerToken?: string;
  tokensByMember?: Record<string, string>;
  catalogVersion?: number;
};

export type ConclaveMeta = {
  label_ids: number[];
  server: string;
  epoch: number;
  task_id: string;
  artifact_ids: string[];
  status: "ok" | "approval_required" | "declined";
  approval_id: string | null;
};

export type McpImageContent = {
  type: "image";
  data: string;
  mimeType: "image/png" | "image/jpeg";
};

export type McpResult = {
  text: string;
  images?: McpImageContent[];
  isError: boolean;
  conclave: ConclaveMeta | undefined;
};

export function parseServers(spec: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const part of spec
    .split(",")
    .map((p) => p.trim())
    .filter(Boolean)) {
    const [name, url] = part.split("=", 2);
    if (name && url) out[name.trim()] = url.trim();
  }
  return out;
}
