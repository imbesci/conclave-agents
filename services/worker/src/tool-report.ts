/**
 * How agents found and used their tools of late, from the steps of their runs:
 *
 *   pnpm tool-report [days]
 *
 * The searches that missed show people's own words, so treat what it prints like the runs themselves.
 */
import { PgState, toolUsage } from "@conclave/harness";

const days = Number(process.argv[2] ?? 7);
if (!(days > 0)) throw new Error("usage: pnpm tool-report [days]");
const state = new PgState();
try {
  const usage = toolUsage(await state.stepsSince(new Date(Date.now() - days * 24 * 3600_000)));
  const pct = (n: number, of: number) => (of ? `${Math.round((100 * n) / of)}%` : "-");
  const count = (queries: { times: number }[]) => queries.reduce((sum, q) => sum + q.times, 0);
  const [nothing, weak] = [count(usage.nothingFound), count(usage.weak)];
  console.log(`Last ${days} days: ${usage.runs} runs, ${usage.searches} tool searches (${usage.subagentSearches} by subagents), ${pct(nothing + weak, usage.searches)} missed: ${nothing} found nothing and ${weak} only weak matches.`);
  if (usage.nothingFound.length) console.log("\nSearches that found nothing");
  if (usage.nothingFound.length) console.table(usage.nothingFound.slice(0, 30));
  if (usage.weak.length) console.log("\nSearches with only weak matches");
  if (usage.weak.length) console.table(usage.weak.slice(0, 30));
  console.log("\nTools that searches loaded, and whether the run went on to use them");
  console.table(usage.loaded.slice(0, 40).map((l) => ({ ...l, share: pct(l.used, l.times) })));
  console.log("\nTools that were called");
  console.table(usage.called.slice(0, 60));
} finally {
  await state.close();
}
