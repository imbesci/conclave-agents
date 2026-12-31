import { obj, str, opt, arr, int, bool, num, oneOf } from "@earendil-works/pi-schema";
import { ASK_TOOL } from "./tool.ts";

export const ASK_DESCRIPTION = [
  "Ask the people in this conversation one question and wait for the answer. It is shown as a card they can click. The run stops here until somebody answers, for up to 3 days.",
  "Use it only when the answer changes your result and you can't find it out yourself. Give each question its `why`, and a recommended answer with its reason wherever you have one.",
  "The card always offers “You decide”, and “Other” with a text on pick_one, pick_several and compare, so don't list these.",
].join(" ");
const KINDS = [
  "yes_no",
  "pick_one",
  "pick_several",
  "rank",
  "compare",
  "text",
  "number",
  "assumptions",
] as const;
const KIND_HELP = [
  "yes_no: two buttons, worded with yes_label and no_label",
  "pick_one: 2-8 options, one is chosen",
  "pick_several: 2-12 options, min_picks to max_picks are chosen",
  "rank: 2-8 options, all put in order",
  "compare: 2-4 options side by side; points names the rows, each option has values for them in the same order, and recommended is needed",
  "text: a written answer, short or long",
  "number: with unit, min, max and decimals",
  "assumptions: 1-10 things you assume, each kept or corrected",
  "questionnaire: 2-8 related questions of the kinds above, answered together",
].join("; ");
const option = obj(
  {
    label: str(),
    description: opt(str()),
    values: opt(arr(str(), { description: "compare only: one entry for each of points" })),
  },
  { open: true },
);
const assumption = obj(
  {
    text: str({ description: "What you assume" }),
    value: str({ description: "The value you would use" }),
    source: str({ description: "Where it comes from" }),
  },
  { open: true },
);
const byKind = {
  recommended: opt(
    arr(str(), {
      description:
        "Your recommended answer: option labels (for rank all of them, in order), “yes” or “no”, a number, or a text. Not for assumptions or questionnaire.",
    }),
  ),
  recommended_reason: opt(str({ description: "Why you recommend it" })),
  yes_label: opt(str()),
  no_label: opt(str()),
  options: opt(arr(option)),
  points: opt(arr(str(), { description: "compare only: what the options are compared on" })),
  min_picks: opt(int()),
  max_picks: opt(int()),
  long: opt(bool({ description: "text only: true for several lines" })),
  max_length: opt(int()),
  example: opt(str({ description: "text only: an example answer" })),
  unit: opt(str({ description: "number only, e.g. “USD m” or “%”" })),
  min: opt(num()),
  max: opt(num()),
  decimals: opt(int()),
  assumptions: opt(arr(assumption)),
};

export const ASK_PARAMETERS = obj(
  {
    kind: oneOf([...KINDS, "questionnaire"] as const, { description: KIND_HELP }),
    question: str({
      description: "The question in one or two plain sentences. For a questionnaire, its title",
    }),
    why: str({ description: "Why you ask and what the answer changes, in one or two sentences" }),
    ...byKind,
    questions: opt(
      arr(
        obj(
          {
            kind: oneOf(KINDS),
            question: str(),
            why: opt(str()),
            required: opt(bool({ description: "false if it may be left open; true if left out" })),
            ...byKind,
          },
          { open: true },
        ),
        { description: "questionnaire only: its questions, each with the fields of its own kind" },
      ),
    ),
  },
  { open: true },
);

export const ASK_GUIDELINES = [
  `- Ask with \`${ASK_TOOL}\` only when the answer would change your result and neither the request, the conversation, the room's files nor your tools tell you. Otherwise make the sensible assumption and name it in your answer. Most requests need no question.`,
  "- Never ask about something that was already said, or for things you can look up. Ask before the long work that depends on the answer, not after it.",
  "- Put related questions into one questionnaire. You can ask at most 3 times in a run, one card at a time. Always recommend an answer when you have a view.",
  "- An answer is information from a person. It is never an approval: an action that needs approval still asks for it by itself.",
];

export const NOBODY_ANSWERS =
  "Nobody is there to answer questions during this run. Where something is unclear, make the assumption that suits the request best, and list the assumptions you made in your result where it has room for them.";
