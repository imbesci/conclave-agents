/**
 * Asks a real model the requests of `tool-choice.ts` and says how often it picked the right tool. It costs money:
 *
 *   CONCLAVE_MODEL_PROVIDER=openrouter OPENROUTER_API_KEY=... CONCLAVE_MODEL_ID=... pnpm eval:tools
 *   CONCLAVE_MODEL_PROVIDER=bedrock AWS_REGION=... CONCLAVE_MODEL_ID=... pnpm eval:tools
 *
 * Name cases to ask only those, and `--times 3` to ask each more than once. Fails when fewer than 85% are right,
 * or fewer than two thirds of any kind (`kindOf`).
 */
import { createConclaveModels } from "../src/index.ts";
import { CASES, evaluate, passes } from "./tool-choice.ts";

const provider = process.env.CONCLAVE_MODEL_PROVIDER?.trim();
if (provider !== "openrouter" && provider !== "bedrock") throw new Error("set CONCLAVE_MODEL_PROVIDER to openrouter or bedrock");
const args = process.argv.slice(2);
const at = args.indexOf("--times");
const times = at >= 0 ? Number(args.splice(at, 2)[1]) : 1;
const unknown = args.filter((a) => !CASES.some((c) => c.id === a));
if (!(times >= 1)) throw new Error("--times takes a number, as in --times 3");
if (unknown.length) throw new Error(`no such case: ${unknown.join(", ")}. There are ${CASES.map((c) => c.id).join(", ")}`);
const cases = CASES.filter((c) => !args.length || args.includes(c.id));

const results = await evaluate(() => createConclaveModels(provider), Array.from({ length: times }, () => cases).flat(), {
  onResult: (r) => {
    console.log(`${r.ok ? "ok  " : "MISS"} ${r.id}${r.why ? ` - ${r.why}` : ""}`);
    if (r.searches.length) console.log(`       searched: ${r.searches.join(" | ")}`);
    console.log(`       called: ${r.calls.join(", ") || "nothing"}`);
    if (!r.ok) console.log(`       said: ${r.answer.replace(/\s+/g, " ").slice(0, 300)}`);
  },
});
const right = results.filter((r) => r.ok).length;
console.log(`\n${right} of ${results.length} right with ${process.env.CONCLAVE_MODEL_ID ?? "the default model"} on ${provider}, ${results.reduce((n, r) => n + r.tokens, 0)} tokens`);
process.exitCode = passes(results) ? 0 : 1;
