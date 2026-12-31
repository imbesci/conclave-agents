import { defineSignal, defineQuery } from "@temporalio/workflow";
import type { Decision, Answered, Steer, TaskState } from "./types.ts";

export const approvalDecided = defineSignal<[Decision]>("approvalDecided");
export const questionAnswered = defineSignal<[Answered]>("questionAnswered");
export const steerTask = defineSignal<[Steer]>("steerTask");
export const cancelTask = defineSignal("cancelTask");
export const taskState = defineQuery<TaskState>("taskState");
