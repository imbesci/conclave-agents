import { createLogger, type RunDeps } from "@conclave/harness";

export const log = createLogger("conclave.agents.activities");
let deps: RunDeps | undefined;

export function configureActivities(d: RunDeps): void {
  deps = d;
}
export function need(): RunDeps {
  if (!deps) throw new Error("activities used before configureActivities()");
  return deps;
}
