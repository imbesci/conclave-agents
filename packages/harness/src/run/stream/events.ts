import type { CoreClient } from "../../core/client/client.ts";

export type StreamEvent = Parameters<CoreClient["pushStream"]>[1];
export const EPHEMERAL_STREAM_KINDS = new Set<StreamEvent["kind"]>(["token", "thinking", "writing"]);
