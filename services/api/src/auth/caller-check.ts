import { createK8sCallerCheck } from "./kubernetes.ts";

export function callerCheck(): (header: string | undefined) => Promise<boolean> {
  if (process.env.CONCLAVE_SERVICE_AUTH !== "k8s") {
    const expected = `Bearer ${process.env.CONCLAVE_SERVICE_TOKEN ?? "dev-service-token"}`;
    return async (h) => h === expected;
  }
  return createK8sCallerCheck();
}
