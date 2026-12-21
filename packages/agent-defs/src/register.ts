/** Register every agent definition with core. Idempotent; the worker also does this when it starts. */
import { AGENTS, coreDefinition } from "./index.ts";

export async function registerAgents(sessionUrl: string, headers: Record<string, string>): Promise<string[]> {
  const done: string[] = [];
  for (const def of Object.values(AGENTS)) {
    const r = await fetch(`${sessionUrl}/v1/agent-definitions`, {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: JSON.stringify(coreDefinition(def)),
    });
    if (!r.ok) throw new Error(`registering ${def.role} failed: ${r.status} ${await r.text()}`);
    done.push(`${def.role}@${def.version}`);
  }
  return done;
}

if (import.meta.main) {
  const url = process.env.CONCLAVE_SESSION_URL ?? "http://localhost:8101";
  const token = process.env.CONCLAVE_SERVICE_TOKEN ?? "dev-service-token";
  console.log(await registerAgents(url, { authorization: `Bearer ${token}`, "x-conclave-service": "agents" }));
}
