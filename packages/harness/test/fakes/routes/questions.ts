import { body, send } from "../http.ts";
import type { FakeQuestion } from "../records.ts";
import type { FakeCore } from "../core.ts";

import type { CoreRequest } from "../core-request.ts";

export async function routeQuestions(core: FakeCore, { req, res, parts }: CoreRequest): Promise<boolean> {
  const reply = (status: number, data: unknown) => (send(res, status, data), true);
  if (parts[1] === "tasks" && parts[3] === "questions") {
    const b = await body(req);
    core.questionsAsked++;
    let q = core.questions.find((x) => x.task_id === parts[2] && x.call_id === b.call_id);
    if (!q) {
      const mine = core.questions.filter((x) => x.task_id === parts[2]);
      if (mine.length >= 3)
        return reply(409, {
          detail: { error: "question_limit", reason: "You have asked 3 times in core run." },
        });
      if (!b.question.why) {
        return reply(422, {
          detail: {
            error: "invalid_question",
            reason: "Correct it and ask again.",
            problems: ["why is missing"],
          },
        });
      }
      q = {
        question_id: `qst_${core.questions.length + 1}`,
        task_id: parts[2]!,
        call_id: b.call_id,
        workflow_id: b.workflow_id,
        question: b.question,
        status: "pending",
        settled: {},
        expires_at: new Date(Date.now() + 3 * 24 * 3600_000).toISOString(),
      };
      core.questions.push(q);
    }
    return reply(200, outcome(q));
  }
  if (parts[1] === "tasks" && parts[3] === "question-message") {
    const b = await body(req);
    const q = core.questions.find((x) => x.task_id === parts[2] && x.status === "pending");
    if (!q || core.shutOut.has(b.author)) return reply(200, { closed: false });
    core.settle(q, "answered", { answered_by: b.author, answer: b.text });
    return reply(200, { closed: true, question_id: q.question_id });
  }
  if (parts[1] === "questions" && parts[3] === "outcome") {
    return reply(200, outcome(core.questions.find((x) => x.question_id === parts[2])!));
  }
  if (parts[1] === "question-wakes" && parts[2] === "claim") return reply(200, core.questionWakes);
  if (parts[1] === "question-wakes" && parts[3] === "done") {
    core.questionWakes = core.questionWakes.filter((q) => q.question_id !== parts[2]);
    return reply(200, { ok: true });
  }
  return false;
}

function outcome(q: FakeQuestion) {
  return { question_id: q.question_id, status: q.status, expires_at: q.expires_at, ...q.settled };
}
