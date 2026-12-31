import { orStop } from "./agent-tasks.ts";
import { need } from "./dependencies.ts";

export async function tendJob(kind: string, id: string): Promise<{ again_in: number | null }> {
  const { core } = need();
  return orStop(core.tend(kind, id));
}
