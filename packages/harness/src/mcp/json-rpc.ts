import type { McpResult, McpImageContent, ConclaveMeta } from "./types.ts";

export function parseMcpToolResult(
  result: {
    content?: unknown;
    isError?: unknown;
    _meta?: unknown;
  },
  isBuiltin: boolean,
): McpResult {
  const content = (Array.isArray(result.content) ? result.content : []) as {
    type: string;
    text?: string;
    data?: string;
    mimeType?: string;
  }[];
  const images: McpImageContent[] = [];
  let imageB64Bytes = 0;
  const textParts: string[] = [];
  for (const c of content) {
    if (c.type === "text") {
      textParts.push(c.text ?? "");
    } else if (
      isBuiltin &&
      c.type === "image" &&
      (c.mimeType === "image/png" || c.mimeType === "image/jpeg") &&
      typeof c.data === "string" &&
      c.data.length > 0 &&
      c.data.length <= 500000 &&
      images.length < 8 &&
      imageB64Bytes + c.data.length <= 3000000
    ) {
      images.push({ type: "image", data: c.data, mimeType: c.mimeType });
      imageB64Bytes += c.data.length;
    } else {
      textParts.push(`[${c.type}]`);
    }
  }
  const text = textParts.join("\n");
  const meta = isBuiltin
    ? ((result._meta as Record<string, unknown> | undefined)?.conclave as ConclaveMeta | undefined)
    : undefined;
  return {
    text,
    ...(images.length ? { images } : {}),
    isError: Boolean(result.isError),
    conclave: meta,
  };
}

export type JsonRpcResponse = {
  jsonrpc?: string;
  id?: string | number | null;
  result?: { content?: unknown; isError?: unknown; _meta?: unknown };
  error?: { code?: number; message?: string; data?: unknown };
};

export function parseSseJsonRpc(raw: string, expectedId: number): JsonRpcResponse | undefined {
  let fallback: JsonRpcResponse | undefined;
  const blocks = raw.split(/\r?\n\r?\n/);
  for (const block of blocks) {
    const dataLines: string[] = [];
    for (const line of block.split(/\r?\n/)) {
      if (line.startsWith("data:")) {
        dataLines.push(line.slice(5).trimStart());
      }
    }
    if (!dataLines.length) continue;
    const payload = dataLines.join("\n").trim();
    if (!payload) continue;
    try {
      const parsed = JSON.parse(payload) as JsonRpcResponse;
      if (parsed && typeof parsed === "object" && ("result" in parsed || "error" in parsed)) {
        if (parsed.id === expectedId) return parsed;
        fallback ??= parsed;
      }
    } catch {}
  }
  return fallback;
}
