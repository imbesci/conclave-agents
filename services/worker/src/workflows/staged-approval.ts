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
export async function runStagedApproval<T extends StagedRecord>(opts: {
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
}): Promise<StagedApprovalBaseState> {
  let decisionSeq = 0;
  let cancelled = false;
  const st: StagedApprovalBaseState = {
    requestId: opts.requestId,
    phase: "pending",
    currentStage: 0,
    remindersSent: 0,
  };
  setHandler(opts.decisionSignal, () => {
    decisionSeq += 1;
  });
  setHandler(opts.cancelSignal, () => {
    cancelled = true;
  });
  setHandler(opts.stateQuery, () => st);

  const countEarly = patched("approval-decision-while-telling-v1");
  let seenSeq = decisionSeq;
  let req = await opts.fetch(opts.requestId);
  st.currentStage = req.current_stage ?? 0;

  const reminderHours = req.reminder_hours ?? req.approval_policy?.reminder_hours ?? 24;
  const ttlHours = req.ttl_hours ?? req.approval_policy?.ttl_hours ?? 168;
  const reminderMs = opts.reminderMs ?? Math.max(1, reminderHours) * 60 * 60 * 1000;
  const ttlMs = opts.ttlMs ?? Math.max(1, ttlHours) * 60 * 60 * 1000;
  const parsedCreated = opts.ttlMs === undefined && req.created_at ? Date.parse(req.created_at) : Number.NaN;
  const deadline = Number.isFinite(parsedCreated) ? parsedCreated + ttlMs : Date.now() + ttlMs;
  let nextReminderAt = Date.now() + reminderMs;

  const tell = (reminder: boolean) => opts.notify(opts.requestId, reminder).catch(ignoreUnlessCancelled);

  let lastStageNotified = -1;
  while (req.status === "pending") {
    if (cancelled) {
      if (!opts.reverifyCancel) {
        st.phase = "cancelled";
        return st;
      }
      req = await opts.fetch(opts.requestId);
      if (req.status !== "pending") break;
      cancelled = false;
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
      return st;
    }

    const waitMs = Math.min(Math.max(1, nextReminderAt - now), remaining);
    if (!countEarly) seenSeq = decisionSeq;
    const woke = await condition(() => decisionSeq > seenSeq || cancelled, waitMs);

    if (cancelled && !opts.reverifyCancel) {
      st.phase = "cancelled";
      return st;
    }

    seenSeq = decisionSeq;
    req = await opts.fetch(opts.requestId);
    if (req.status === "pending") {
      if (cancelled) cancelled = false;
      if (!woke && Date.now() >= nextReminderAt && Date.now() < deadline) {
        await tell(true);
        st.remindersSent += 1;
        nextReminderAt = Date.now() + reminderMs;
      }
      continue;
    }
    break;
  }

  if (req.status === "declined" || req.status === "expired" || req.status === "cancelled") {
    st.phase = req.status;
    return st;
  }
  if (cancelled && !opts.reverifyCancel) {
    st.phase = "cancelled";
    return st;
  }

  if (req.status === "scheduled" || (req.status === "approved" && req.scheduled_for)) {
    let wakes: boolean | undefined;
    for (;;) {
      const delay = (req.scheduled_for ? Date.parse(req.scheduled_for) : 0) - Date.now();
      if (delay <= 0) break;
      st.phase = "scheduled";
      wakes ??= patched("scheduled-change-wakes-v1");
      await condition(() => cancelled || (wakes === true && decisionSeq > seenSeq), delay);
      if (cancelled) {
        st.phase = "cancelled";
        return st;
      }
      seenSeq = decisionSeq;
      req = await opts.fetch(opts.requestId);
      if (req.status === "cancelled") {
        st.phase = "cancelled";
        return st;
      }
      if (!wakes || req.status === "applied") break;
    }
  }

  if (req.status !== "applied") {
    req = await opts.apply(opts.requestId);
  }
  if (req.status === "cancelled") {
    st.phase = "cancelled";
    return st;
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

  return st;
}
