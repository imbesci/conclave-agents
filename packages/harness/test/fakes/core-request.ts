import type { IncomingMessage, ServerResponse } from "node:http";
import type { FakeCore } from "./core.ts";

export type CoreRequest = {
  req: IncomingMessage;
  res: ServerResponse;
  url: URL;
  parts: string[];
};

export type CoreRoute = (core: FakeCore, request: CoreRequest) => Promise<boolean>;
