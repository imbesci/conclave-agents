import { obj, str, opt, arr, oneOf } from "@earendil-works/pi-schema";

export function delegateParameters() {
  const params = obj(
    {
      title: str({
        description:
          'What this piece of work is, in 2 to 6 words, as people see it on its card, e.g. "Build Q4 Credit Deck"',
      }),
      task: str({
        description:
          "Everything the subagent needs, as it sees none of this conversation: the goal, the context, the facts and source ids found so far, and what to give back in which format",
      }),
      seed_paths: opt(
        arr(str(), {
          description:
            "Paths of files saved in your Python sandbox that the subagent should start with a copy of",
        }),
      ),
      allowed_tools: opt(
        arr(str(), {
          description:
            'Only to limit the subagent: the tools it may use, e.g. ["store1.*", "sandbox.python"]. Leave out to give it all of yours',
        }),
      ),
      deliverables: opt(
        arr(str(), {
          description:
            'Names of the files it must export, e.g. ["q4-deck.pptx"]. The status says which are missing',
        }),
      ),
      effort: opt(
        oneOf(["low", "medium", "high"], {
          description:
            "How hard it thinks. high for real reasoning, low for mechanical builds and lookups. Default: medium, or what the person chose",
        }),
      ),
      size: opt(
        oneOf(["small", "medium", "large"], {
          description:
            "How much work it is, which sets its turn limit: small for a lookup or one file, large for long multi-step work. Default: medium",
        }),
      ),
      preload_tools: opt(
        arr(str(), {
          description:
            'Tools of yours it will surely need, so it needn\'t search for them, e.g. ["store1.search"]',
        }),
      ),
      model: opt(
        str({ description: "Id of the model it runs on, from the list above. Default: the one you run on" }),
      ),
      continue: opt(
        str({
          description:
            "Id of a finished subagent (`subagent` in its status) to give this `task` to as a follow-up, instead of a new one. It keeps its conversation, tools and saved files",
        }),
      ),
    },
    { open: true },
  );
  return params;
}
