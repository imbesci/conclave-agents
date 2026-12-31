import { createConclaveModels } from "../src/index.ts";
import { CASES } from "./cases.ts";
import { evaluate, passes } from "./tool-choice.ts";

const provider = process.env.CONCLAVE_MODEL_PROVIDER?.trim();
if (provider !== "openrouter" && provider !== "bedrock")
  throw new Error("set CONCLAVE_MODEL_PROVIDER to openrouter or bedrock");
const args = process.argv.slice(2);
const at = args.indexOf("--times");
const times = at >= 0 ? Number(args.splice(at, 2)[1]) : 1;
const unknown = args.filter((a) => !CASES.some((c) => c.id === a));
if (!(times >= 1)) throw new Error("--times takes a number, as in --times 3");
if (unknown.length)
  throw new Error(`no such case: ${unknown.join(", ")}. There are ${CASES.map((c) => c.id).join(", ")}`);
const cases = CASES.filter((c) => !args.length || args.includes(c.id));

const results = await evaluate(
  () => createConclaveModels(provider),
  Array.from({ length: times }, () => cases).flat(),
  {
    onResult: (r) => {
      console.log(`${r.ok ? "ok  " : "MISS"} ${r.id}${r.why ? ` - ${r.why}` : ""}`);
      if (r.searches.length) console.log(`       searched: ${r.searches.join(" | ")}`);
      console.log(`       called: ${r.calls.join(", ") || "nothing"}`);
      if (!r.ok) console.log(`       said: ${r.answer.replace(/\s+/g, " ").slice(0, 300)}`);
    },
  },
);
const right = results.filter((r) => r.ok).length;
console.log(
  `\n${right} of ${results.length} right with ${process.env.CONCLAVE_MODEL_ID ?? "the default model"} on ${provider}, ${results.reduce((n, r) => n + r.tokens, 0)} tokens`,
);
process.exitCode = passes(results) ? 0 : 1;
