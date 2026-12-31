import { toolMatches } from "@conclave/agent-defs";

export function intersect(child: readonly string[], parent: readonly string[]): string[] {
  const out = new Set<string>();
  for (const c of child)
    for (const p of parent) {
      if (toolMatches(p, c) || p === c) out.add(c);
      else if (c === "*" || (c.endsWith(".*") && toolMatches(c, p))) out.add(p);
    }
  return [...out].sort();
}
