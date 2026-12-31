import type { Conversation } from "@earendil-works/pi-durable";
import type { CorrectionViolation } from "../memory/standing-corrections.ts";
import type { WritingProgress } from "./stream/writing-preview.ts";

export type RunFlags = {
  abortedBySignal: boolean;
  abortedByBudget: boolean;
  abortedByTokenBudget: boolean;
  runSettled: boolean;
  onAbort?: (() => void) | undefined;
  onInterrupt?: (() => void) | undefined;
  streamFlushTimer?: NodeJS.Timeout | undefined;
  detachObserver?: (() => void) | undefined;
  detachCommitObserver?: (() => void) | undefined;
};

export type RunTimers = {
  quiet: () => void;
  quietTimer?: NodeJS.Timeout | undefined;
  steerTimer?: NodeJS.Timeout | undefined;
  wakeTimer?: NodeJS.Timeout | undefined;
  budgetTimer?: NodeJS.Timeout | undefined;
};
export type StreamProgress = {
  lastSeq: number;
  lastSentText: string;
  lastSentThinking: string;
  pendingText: string;
  pendingThinking: string;
  lastSentWriting: string;
  writingSentAt: number;
};
export type NoticedOnTheWay = { sawInit409: boolean; sawTaskStopped: boolean; calculatorsFailed: boolean };
export type WritingState = { pendingWriting?: WritingProgress | undefined };

export type ModelChoice = { invalidModelReason?: string | undefined };
export type Submission = Awaited<ReturnType<Conversation["submit"]>>;
export type Settled = Awaited<ReturnType<Submission["wait"]>>;
export type RunAnswer = {
  settled: Settled | undefined;
  keptArtifacts?: string[] | undefined;
  correctionWarnings?: CorrectionViolation[] | undefined;
  checkCycle: number;
};
export type FollowUps = { accepting: boolean };
