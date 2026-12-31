import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { z } from "zod";
import { body, listen } from "./http.ts";
import type { FakeScenario, FakeDiagram } from "./records.ts";

type ToolReply = { text: string; meta?: Record<string, unknown>; isError?: boolean };
type ToolImpl = (args: any, token: { task: string; tool: string }) => ToolReply | Promise<ToolReply>;

export class FakeMcp {
  scenarios = new Map<string, FakeScenario>();
  scenarioErrorOnce: { status: number; detail: unknown } | null = null;
  taskCalculators: Array<{
    source: "library" | "room";
    calc_id?: string;
    slug?: string;
    scope: string;
    scope_label?: string;
    version: number;
    title: string;
    when_to_use?: string;
  }> = [];
  scenarioRuns: Array<Record<string, unknown>> = [];
  diagrams = new Map<string, FakeDiagram>();
  diagramErrorOnce: { status: number; detail: unknown } | null = null;
  url = "";
  calls: { tool: string; task: string; args: unknown }[] = [];
  readonly name: string;
  private readonly tools: Record<string, { schema: z.ZodRawShape; impl: ToolImpl }>;
  private server: Server;

  constructor(name: string, tools: Record<string, { schema: z.ZodRawShape; impl: ToolImpl }>) {
    this.name = name;
    this.tools = tools;
    this.server = createServer((req, res) => void this.handle(req, res));
  }

  async start() {
    this.url = `${await listen(this.server)}/mcp`;
    return this;
  }

  stop() {
    this.server.close();
  }

  private async handle(req: IncomingMessage, res: ServerResponse) {
    const [, task, tool] = (req.headers.authorization ?? "").replace("Bearer ", "").split("|");
    if (!task || !tool?.startsWith(`${this.name}.`)) {
      res.writeHead(401).end();
      return;
    }
    const mcp = new McpServer({ name: this.name, version: "0" });
    for (const [name, def] of Object.entries(this.tools)) {
      mcp.registerTool(
        name,
        { description: `${this.name} ${name}`, inputSchema: def.schema },
        async (args: any) => {
          if (tool !== `${this.name}.${name}` && !tool.endsWith(".list_files")) {
            return {
              content: [{ type: "text" as const, text: "refused: wrong tool" }],
              isError: true,
            };
          }
          this.calls.push({ tool: name, task, args });
          const out = await def.impl(args, { task, tool });
          return {
            content: [{ type: "text" as const, text: out.text }],
            isError: out.isError ?? false,
            _meta: out.meta
              ? {
                  conclave: {
                    label_ids: [],
                    server: this.name,
                    epoch: 1,
                    task_id: task,
                    artifact_ids: [],
                    status: "ok",
                    approval_id: null,
                    ...out.meta,
                  },
                }
              : undefined,
          };
        },
      );
    }
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    });
    res.on("close", () => {
      void transport.close();
      void mcp.close();
    });
    await mcp.connect(transport);
    await transport.handleRequest(req, res, await body(req));
  }
}
