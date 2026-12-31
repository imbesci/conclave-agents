import { AsyncLocalStorage } from "node:async_hooks";

type ToolApprovalHeaderCtx = { approvalId?: string; callId?: string };
export const _toolApprovalStorage = new AsyncLocalStorage<ToolApprovalHeaderCtx>();

export function withToolApprovalContext<T>(ctx: ToolApprovalHeaderCtx, fn: () => Promise<T>): Promise<T> {
  return _toolApprovalStorage.run(ctx, fn);
}
