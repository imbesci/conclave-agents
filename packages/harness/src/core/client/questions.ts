import type { QuestionOutcome, QuestionWake } from "../records/tasks.ts";
import { CoreRoomCalls } from "./rooms.ts";

export class CoreQuestionCalls extends CoreRoomCalls {
  askQuestion(
    taskId: string,
    callId: string,
    workflowId: string,
    question: unknown,
  ): Promise<QuestionOutcome> {
    return this.ok("POST", `/v1/tasks/${taskId}/questions`, {
      call_id: callId,
      workflow_id: workflowId,
      question,
    });
  }

  questionOutcome(questionId: string): Promise<QuestionOutcome> {
    return this.ok("GET", `/v1/questions/${questionId}/outcome`);
  }

  questionMessage(
    taskId: string,
    author: string,
    text: string,
  ): Promise<{ closed: boolean; question_id?: string }> {
    return this.ok("POST", `/v1/tasks/${taskId}/question-message`, { author, text });
  }

  claimQuestionWakes(): Promise<QuestionWake[]> {
    return this.ok("POST", "/v1/question-wakes/claim", {});
  }

  questionWakeDone(questionId: string): Promise<unknown> {
    return this.ok("POST", `/v1/question-wakes/${questionId}/done`, {});
  }
}
