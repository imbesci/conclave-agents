import {
  isCancellation,
  defineSignal,
  defineQuery,
  setHandler,
  patched,
  condition,
  sleep,
} from "@temporalio/workflow";

export type StagedApprovalBaseState = {
  requestId: string;
  phase:
    | "pending"
    | "scheduled"
    | "applied"
    | "waiting_revert"
    | "reverted"
    | "declined"
    | "expired"
    | "cancelled";
  currentStage: number;
  remindersSent: number;
};
type StagedRecord = {
  status: string;
  current_stage?: number;
  created_at?: string | null;
  scheduled_for?: string | null;
  expires_at?: string | null;
  reverted_at?: string | null;
  reminder_hours?: number;
  ttl_hours?: number;
  approval_policy?: { reminder_hours?: number; ttl_hours?: number };
};
function ignoreUnlessCancelled(err: unknown): void {
  if (isCancellation(err)) throw err;
}
type StagedApprovalOptions<T extends StagedRecord> = {
  requestId: string;
  reminderMs?: number;
  ttlMs?: number;
  decisionSignal: ReturnType<typeof defineSignal<[{ decidedBy?: string }]>>;
  cancelSignal: ReturnType<typeof defineSignal>;
  stateQuery: ReturnType<typeof defineQuery<any>>;
  fetch: (id: string) => Promise<T>;
  notify: (id: string, reminder: boolean) => Promise<unknown>;
  apply: (id: string) => Promise<T>;
  expire: (id: string) => Promise<unknown>;
  revert?: (id: string) => Promise<unknown>;
  reverifyCancel?: boolean;
};
type Heard = { decisionSeq: number; seenSeq: number; cancelled: boolean };
type StagedRun<T extends StagedRecord> = {
  opts: StagedApprovalOptions<T>;
  st: StagedApprovalBaseState;
  heard: Heard;
};

function readTiming<T extends StagedRecord>(opts: StagedApprovalOptions<T>, req: T) {
  const reminderHours = req.reminder_hours ?? req.approval_policy?.reminder_hours ?? 24;
  const ttlHours = req.ttl_hours ?? req.approval_policy?.ttl_hours ?? 168;
  const reminderMs = opts.reminderMs ?? Math.max(1, reminderHours) * 60 * 60 * 1000;
  const ttlMs = opts.ttlMs ?? Math.max(1, ttlHours) * 60 * 60 * 1000;
  const parsedCreated = opts.ttlMs === undefined && req.created_at ? Date.parse(req.created_at) : Number.NaN;
  const deadline = Number.isFinite(parsedCreated) ? parsedCreated + ttlMs : Date.now() + ttlMs;
  return { reminderMs, deadline };
}

async function waitForDecision<T extends StagedRecord>(
  { opts, st, heard }: StagedRun<T>,
  first: T,
  countEarly: boolean,
): Promise<T | undefined> {
  let req = first;
  const { reminderMs, deadline } = readTiming(opts, req);
  let nextReminderAt = Date.now() + reminderMs;
  const tell = (reminder: boolean) => opts.notify(opts.requestId, reminder).catch(ignoreUnlessCancelled);

  let lastStageNotified = -1;
  while (req.status === "pending") {
    if (heard.cancelled) {
      if (!opts.reverifyCancel) {
        st.phase = "cancelled";
        return undefined;
      }
      req = await opts.fetch(opts.requestId);
      if (req.status !== "pending") break;
      heard.cancelled = false;
    }
    st.phase = "pending";
    st.currentStage = req.current_stage ?? 0;

    if (lastStageNotified !== st.currentStage) {
      await tell(false);
      lastStageNotified = st.currentStage;
      nextReminderAt = Date.now() + reminderMs;
    }

    const now = Date.now();
    const remaining = deadline - now;
    if (remaining <= 0) {
      await opts.expire(opts.requestId);
      st.phase = "expired";
      return undefined;
    }

    const waitMs = Math.min(Math.max(1, nextReminderAt - now), remaining);
    if (!countEarly) heard.seenSeq = heard.decisionSeq;
    const woke = await condition(() => heard.decisionSeq > heard.seenSeq || heard.cancelled, waitMs);

    if (heard.cancelled && !opts.reverifyCancel) {
      st.phase = "cancelled";
      return undefined;
    }

    heard.seenSeq = heard.decisionSeq;
    req = await opts.fetch(opts.requestId);
    if (req.status !== "pending") break;
    if (heard.cancelled) heard.cancelled = false;
    if (!woke && Date.now() >= nextReminderAt && Date.now() < deadline) {
      await tell(true);
      st.remindersSent += 1;
      nextReminderAt = Date.now() + reminderMs;
    }
  }
  return req;
}

async function waitForSchedule<T extends StagedRecord>(
  { opts, st, heard }: StagedRun<T>,
  decided: T,
): Promise<T | undefined> {
  let req = decided;
  let wakes: boolean | undefined;
  for (;;) {
    const delay = (req.scheduled_for ? Date.parse(req.scheduled_for) : 0) - Date.now();
    if (delay <= 0) return req;
    st.phase = "scheduled";
    wakes ??= patched("scheduled-change-wakes-v1");
    await condition(() => heard.cancelled || (wakes === true && heard.decisionSeq > heard.seenSeq), delay);
    if (heard.cancelled) {
      st.phase = "cancelled";
      return undefined;
    }
    heard.seenSeq = heard.decisionSeq;
    req = await opts.fetch(opts.requestId);
    if (req.status === "cancelled") {
      st.phase = "cancelled";
      return undefined;
    }
    if (!wakes || req.status === "applied") return req;
  }
}

async function applyThenRevert<T extends StagedRecord>({ opts, st }: StagedRun<T>, ready: T): Promise<void> {
  const req = ready.status === "applied" ? ready : await opts.apply(opts.requestId);
  if (req.status === "cancelled") {
    st.phase = "cancelled";
    return;
  }
  st.phase = "applied";

  if (opts.revert && req.expires_at && !req.reverted_at) {
    const ttlLeft = Date.parse(req.expires_at) - Date.now();
    if (ttlLeft > 0) {
      st.phase = "waiting_revert";
      await sleep(ttlLeft);
    }
    await opts.revert(opts.requestId);
    st.phase = "reverted";
  }
}

export async function runStagedApproval<T extends StagedRecord>(
  opts: StagedApprovalOptions<T>,
): Promise<StagedApprovalBaseState> {
  const heard: Heard = { decisionSeq: 0, seenSeq: 0, cancelled: false };
  const st: StagedApprovalBaseState = {
    requestId: opts.requestId,
    phase: "pending",
    currentStage: 0,
    remindersSent: 0,
  };
  setHandler(opts.decisionSignal, () => {
    heard.decisionSeq += 1;
  });
  setHandler(opts.cancelSignal, () => {
    heard.cancelled = true;
  });
  setHandler(opts.stateQuery, () => st);

  const countEarly = patched("approval-decision-while-telling-v1");
  heard.seenSeq = heard.decisionSeq;
  const first = await opts.fetch(opts.requestId);
  st.currentStage = first.current_stage ?? 0;

  const run: StagedRun<T> = { opts, st, heard };
  const decided = await waitForDecision(run, first, countEarly);
  if (!decided) return st;
  if (decided.status === "declined" || decided.status === "expired" || decided.status === "cancelled") {
    st.phase = decided.status;
    return st;
  }
  if (heard.cancelled && !opts.reverifyCancel) {
    st.phase = "cancelled";
    return st;
  }

  const isScheduled =
    decided.status === "scheduled" || (decided.status === "approved" && decided.scheduled_for);
  const ready = isScheduled ? await waitForSchedule(run, decided) : decided;
  if (ready) await applyThenRevert(run, ready);
  return st;
}
