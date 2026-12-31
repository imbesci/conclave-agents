import type { StreamEvent } from "../../core/records/stream-events.ts";

export const EPHEMERAL_STREAM_KINDS = new Set<StreamEvent["kind"]>(["token", "thinking", "writing"]);
