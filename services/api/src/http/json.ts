import { currentTraceId } from "@conclave/harness";
import type { IncomingMessage, ServerResponse } from "node:http";

export async function json(req: IncomingMessage): Promise<any> {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  if (!chunks.length) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString());
  } catch {
    throw new SyntaxError("invalid JSON body");
  }
}
export function send(res: ServerResponse, status: number, data: unknown) {
  const hdrs: Record<string, string> = { "content-type": "application/json" };
  const tid = currentTraceId();
  if (tid) hdrs["x-trace-id"] = tid;
  const tp = res.getHeader("traceparent");
  if (typeof tp === "string") hdrs.traceparent = tp;
  res.writeHead(status, hdrs);
  res.end(JSON.stringify(data));
}
