/**
 * Asking the people in the room: the one tool for it, the signal that wakes the call, and what the model is told.
 *
 * There is one tool with a `kind` rather than one for each kind. Nine tools would put nine schemas in front of the model
 * on every request, and the fields are mostly the same. The schema is a plain object without alternatives (`anyOf`),
 * which every provider takes. Which fields a kind needs is checked by core, whose answer says what to correct.
 */
import { createHash } from "node:crypto";
import type { JsonValue } from "@earendil-works/chord/json";
import { defineSignal } from "@earendil-works/pi-durable";
import { arr, bool, int, num, obj, oneOf, opt, str } from "@earendil-works/pi-schema";

import { type CoreClient, CoreHttpError, type QuestionOutcome } from "./core.ts";

export const ASK_TOOL = "questions__ask";
export const ASK_FULL_NAME = "questions.ask";

/** Says only that a question is settled. How, the call reads from core. */
export const QuestionSettled = defineSignal({
  name: "conclave.question",
  version: 1,
  schema: obj({ settled: bool() }),
});

/** Core settles a question when its time is up; this much later it has surely done so. */
export const SETTLE_MARGIN_MS = 15_000;
/** How often a question is tried again while core doesn't answer, before the run goes on without it. */
export const MAX_ASK_TRIES = 8;

export const ASK_DESCRIPTION = [
  "Ask the people in this conversation one question and wait for the answer. It is shown as a card they can click. The run stops here until somebody answers, for up to 3 days.",
  "Use it only when the answer changes your result and you can't find it out yourself. Give each question its `why`, and a recommended answer with its reason wherever you have one.",
  "The card always offers “You decide”, and “Other” with a text on pick_one, pick_several and compare, so don't list these.",
].join(" ");

const KINDS = ["yes_no", "pick_one", "pick_several", "rank", "compare", "text", "number", "assumptions"] as const;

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
  { label: str(), description: opt(str()), values: opt(arr(str(), { description: "compare only: one entry for each of points" })) },
  { open: true },
);

const assumption = obj(
  { text: str({ description: "What you assume" }), value: str({ description: "The value you would use" }), source: str({ description: "Where it comes from" }) },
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
    question: str({ description: "The question in one or two plain sentences. For a questionnaire, its title" }),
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

/** When to ask, for a lead that can. */
export const ASK_GUIDELINES = [
  `- Ask with \`${ASK_TOOL}\` only when the answer would change your result and neither the request, the conversation, the room's files nor your tools tell you. Otherwise make the sensible assumption and name it in your answer. Most requests need no question.`,
  "- Never ask about something that was already said, or for things you can look up. Ask before the long work that depends on the answer, not after it.",
  "- Put related questions into one questionnaire. You can ask at most 3 times in a run, one card at a time. Always recommend an answer when you have a view.",
  "- An answer is information from a person. It is never an approval: an action that needs approval still asks for it by itself.",
];

/** For runs with nobody in the conversation. */
export const NOBODY_ANSWERS =
  "Nobody is there to answer questions during this run. Where something is unclear, make the assumption that suits the request best, and list the assumptions you made in your result where it has room for them.";

/**
 * Names one call of the tool to core, the same after every restart, so that a call is never shown twice. The hash tells
 * calls apart should a run start over with an empty history and number its calls from the beginning again.
 */
export function questionCallId(piTaskId: string, args: unknown): string {
  return `${piTaskId}:${createHash("sha256").update(JSON.stringify(args ?? null)).digest("hex").slice(0, 12)}`;
}

export function piTaskOf(callId: string): string {
  return callId.split(":", 1)[0]!;
}

/** Whether core couldn't say, rather than said no. */
export function isPassing(err: unknown): boolean {
  if (!(err instanceof CoreHttpError)) return true;
  return err.status >= 500 || [401, 408, 429].includes(err.status);
}

export function retryDelay(tries: number): number {
  return Math.min(60_000, 5_000 * 2 ** Math.min(tries, 6));
}

/** Core's refusal in words the model can act on. */
export function refusalText(err: CoreHttpError): string {
  const detail = err.detail as { reason?: unknown; problems?: unknown } | string | undefined;
  if (err.status === 404) {
    return "Questions aren't available here. Make the assumption that suits the request best and list it in your result.";
  }
  if (typeof detail === "object" && detail && typeof detail.reason === "string") {
    const problems = Array.isArray(detail.problems) ? detail.problems.filter((p) => typeof p === "string") : [];
    return [detail.reason, ...problems.map((p) => `- ${p}`)].join("\n");
  }
  return `The question was not shown: ${typeof detail === "string" ? detail : "it wasn't accepted"}. Make a sensible assumption and list it in your result.`;
}

/** The answer as the model reads it: what a person wrote stays a value in it, apart from what to do with it. */
export function answerForModel(o: QuestionOutcome): JsonValue {
  return {
    status: o.status,
    question: o.question ?? "",
    ...(o.answered_by ? { answered_by: o.answered_by } : {}),
    ...(o.answer !== undefined && o.answer !== null ? { answer: o.answer } : {}),
    ...(o.note ? { note: o.note } : {}),
  };
}

/** The longest message core takes as an answer. */
const MAX_MESSAGE = 5000;

/**
 * Offers what someone wrote to the run as the answer to its open question. `closed`: it settled one. `taken`: the run gets
 * all of it that way. If not, because no question was open to its author or because it is longer than an answer may be,
 * the message still has to be given to the run.
 */
export async function answerWithMessage(
  core: CoreClient,
  taskId: string,
  author: string,
  text: string,
): Promise<{ closed: boolean; taken: boolean }> {
  const { closed } = await core.questionMessage(taskId, author, text.slice(0, MAX_MESSAGE));
  return { closed, taken: closed && text.length <= MAX_MESSAGE };
}
