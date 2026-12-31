import type { RunConversation } from "../state.ts";
import { answerWithMessage, isPassing } from "../../questions/answering.ts";
import type { Submission, FollowUps } from "../state.ts";
import { createChildSteering } from "./children.ts";
import type { SteerIn } from "./types.ts";

export function createSteering({
  context,
  task,
  isWorkflow,
  isBackground,
  deps,
  def,
  inTurn,
  harness,
  run,
  root,
  enqueueStream,
}: RunConversation) {
  const answersQuestion = async (s: SteerIn): Promise<boolean> => {
    if (task.can_ask === undefined || isBackground || isWorkflow) return false;
    for (let n = 1; ; n++) {
      try {
        return (await answerWithMessage(deps.core, task.task_id, s.author, s.text)).taken;
      } catch (err) {
        if (!isPassing(err) || n === 3) return false;
        await new Promise((r) => setTimeout(r, 400 * n));
      }
    }
  };
  const applied = new Set<string>();
  const pendingFollowUps: Array<Submission> = [];
  const followUps: FollowUps = { accepting: true };
  const { formatSteerContent, broadcastSteerToChildren } = createChildSteering(context, task, harness, root);
  const applySteer = (s: SteerIn) => inTurn(() => applySteerNow(s));
  const applySteerNow = async (s: SteerIn) => {
    if (applied.has(s.steerId) || run.runSettled) return;
    const mode: "steer" | "follow_up" = s.mode === "follow_up" ? "follow_up" : "steer";
    if (mode === "follow_up" && !followUps.accepting) return;
    const prefix = mode === "follow_up" ? "Follow-up" : "Steer";
    try {
      if (!(await answersQuestion(s))) {
        const sub = await root.submit(
          {
            type: "input",
            content: formatSteerContent(s, prefix),
            whenBusy: mode === "follow_up" ? "followUp" : "steer",
            requestId: `steer:${s.steerId}`,
          },
          context,
        );
        if (mode === "follow_up") {
          pendingFollowUps.push(sub);
        } else {
          await broadcastSteerToChildren(s);
        }
      }
      applied.add(s.steerId);
      await deps.steers?.markSteerApplied(s.steerId);
      enqueueStream({
        kind: "steer",
        role: def.role,
        steer_id: s.steerId,
        author: s.author,
        text: s.text,
        mode,
        applied: true,
      });
    } catch {}
  };
  return { pendingFollowUps, followUps, applySteer };
}
