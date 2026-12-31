import { sleep, continueAsNew } from "@temporalio/workflow";
import { tendJob } from "./activities.ts";

export type JobInput = { kind: string; id: string };
const LOOKS_PER_RUN = 500;

export async function superviseJob(input: JobInput): Promise<void> {
  for (let i = 0; i < LOOKS_PER_RUN; i++) {
    const { again_in } = await tendJob(input.kind, input.id);
    if (again_in === null) return;
    await sleep(again_in * 1000);
  }
  await continueAsNew<typeof superviseJob>(input);
}
