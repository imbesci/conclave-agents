import { defineSignal } from "@earendil-works/pi-durable";
import { obj, bool } from "@earendil-works/pi-schema";

export const ASK_TOOL = "questions__ask";
export const ASK_FULL_NAME = "questions.ask";

export const QuestionSettled = defineSignal({
  name: "conclave.question",
  version: 1,
  schema: obj({ settled: bool() }),
});

export const SETTLE_MARGIN_MS = 15000;
export const MAX_ASK_TRIES = 8;
