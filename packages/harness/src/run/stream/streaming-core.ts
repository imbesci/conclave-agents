import type { CoreClient } from "../../core/client/client.ts";
import type { WritingState } from "../state.ts";
import type { RunDeps } from "../types.ts";
import { StreamCoalescer } from "./coalescer.ts";

export function withCoalescedStream(allDeps: RunDeps, isBackground: boolean) {
  const progress: WritingState = {};
  const coalescer = new StreamCoalescer((id, ev) => Promise.resolve(allDeps.core.pushStream?.(id, ev)));
  const pushStream: CoreClient["pushStream"] = (id, ev) => {
    if (ev.kind === "activity") progress.pendingWriting = undefined;
    return coalescer.enqueue(id, ev);
  };
  const core = Object.create(allDeps.core, {
    pushStream: { value: isBackground ? undefined : pushStream },
  }) as CoreClient;
  return { deps: { ...allDeps, core } satisfies RunDeps, coalescer, progress };
}
