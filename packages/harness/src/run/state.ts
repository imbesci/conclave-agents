import type { AgentDefinition } from "@conclave/agent-defs";
import type { Context } from "@earendil-works/chord/context";
import type { Conversation, Harness, ModelRef } from "@earendil-works/pi-durable";
import type { TaskCalculatorCatalogItem } from "../core/records/calculators.ts";
import type { StreamEvent } from "../core/records/stream-events.ts";
import type { TaskRecord } from "../core/records/tasks.ts";
import type { RuntimeConfigSnapshot } from "../core/settings.ts";
import type { CorrectionViolation, StandingCorrectionItem } from "../memory/standing-corrections.ts";
import type { ConclaveModels } from "../models/types.ts";
import type { StreamCoalescer } from "./stream/coalescer.ts";
import type { WritingProgress } from "./stream/writing-preview.ts";
import type { RunDeps, RunInput, TaskUsageSummary } from "./types.ts";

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

export type TaskKind = {
  isWorkflow: boolean;
  isBackground: boolean;
  resultSchema: Record<string, unknown> | undefined;
};
export type Assignment = TaskKind & {
  input: RunInput;
  context: Context;
  task: TaskRecord;
  deps: RunDeps;
  def: AgentDefinition;
  noticed: NoticedOnTheWay;
};
export type OpenRun = Assignment & {
  rtCfg: RuntimeConfigSnapshot | undefined;
  activeModels: ConclaveModels;
  effectiveProvider: string;
  precheckedRootModel: ModelRef;
  explainFailure: (reason: string, detail: unknown, ref: ModelRef | undefined) => string;
  taskCalculators: TaskCalculatorCatalogItem[];
  standingCorrectionsItems: StandingCorrectionItem[];
  tokenBudget: number | null;
  maxSubagents: number;
  coalescer: StreamCoalescer;
  progress: WritingState;
  stopping: AbortController;
  inTurn: <T>(work: () => Promise<T>) => Promise<T>;
  timers: RunTimers;
  run: RunFlags;
  harness: Harness;
  captureUsage: (exceeded?: boolean) => Promise<TaskUsageSummary>;
};
export type RunConversation = OpenRun & {
  root: Conversation;
  nextSeq: () => number;
  enqueueStream: (event: StreamEvent) => void;
};
export type AnsweredRun = RunConversation & {
  outcome: RunAnswer;
  waitFor: (sent: Submission) => Promise<Settled | undefined>;
  sendBack: (draft: string) => Promise<Submission | undefined>;
  pendingFollowUps: Submission[];
  followUps: FollowUps;
  stoppedEarly: () => boolean;
};
