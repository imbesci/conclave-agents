import { CoreHttpError } from "../../core/errors.ts";
import type { Deps } from "../dependencies.ts";
import { text } from "../steps/summaries.ts";

export async function handleCore409(
  deps: Deps,
  taskId: string,
  err: unknown,
): Promise<{
  output: ReturnType<typeof text>;
  isError: true;
  control?: { terminate: true };
}> {
  if (err instanceof CoreHttpError && err.status === 409) {
    const latest = await deps.core.getTask(taskId).catch(() => undefined);
    if (latest && latest.status !== "running") {
      deps.onTaskStopped?.();
      return {
        output: text("This task was stopped; finish now."),
        isError: true,
        control: { terminate: true },
      };
    }
    const detail = err.detail as { message?: unknown } | string | undefined;
    if (detail && typeof detail === "object" && typeof detail.message === "string") {
      return { output: text(detail.message), isError: true };
    }
    return {
      output: text(
        "Room context is unavailable because the room membership epoch changed while this task was running; continue answering with other permitted sources or already-gathered evidence.",
      ),
      isError: true,
    };
  }
  return { output: text((err as Error).message), isError: true };
}
