/**
 * How many subagents of one run may work at once.
 *
 * The count lives in the run's own durable Session, so a crashed or moved worker finds the same slots and the same
 * queue. A subagent holds a slot from before its conversation starts until its answer is in, except while all it does is
 * wait for a person's approval: then the slot goes to the next one in line, and the subagent takes a slot again before it
 * carries on. One that waits for an approval with one call while another still runs is at work, so it keeps its slot.
 *
 * Every change goes through `changeSlots`, which also drops tasks that ended without saying so and hands free slots to
 * whoever has waited longest. `delegateId` is always the Pi task id of the `delegate` call that owns the subagent.
 */
import { defineDoc, defineSignal, type JsonObject, type TaskId, type Tx } from "@earendil-works/pi-durable";
import { bool, obj } from "@earendil-works/pi-schema";

export type SlotWaiter = {
  /** The Pi task asleep on `SlotGranted`: the delegate call itself, or a subagent's tool call after its approval. */
  taskId: string;
  signalKey: string;
  delegateId: string;
};

export type SubagentSlotsDoc = {
  /** Delegates holding a slot. */
  active: string[];
  /** Delegates whose subagent waits for an approval, or for a slot after one; they hold no slot. */
  parked: string[];
  /** Per delegate, its subagent's tool calls waiting for an approval. */
  parkedTools: Record<string, string[]>;
  /** Per delegate, its subagent's tool calls that are running. While one is, the slot is kept. */
  activeTools: Record<string, string[]>;
  /** Longest wait first. */
  waiting: SlotWaiter[];
};

const empty = (): SubagentSlotsDoc => ({ active: [], parked: [], parkedTools: {}, activeTools: {}, waiting: [] });

/** Version 1 kept only the calls that ran again after an approval, as `resumedTools`. */
function fromVersion1(value: JsonObject): SubagentSlotsDoc {
  const { resumedTools, ...rest } = value as Partial<SubagentSlotsDoc> & { resumedTools?: Record<string, string[]> };
  return { ...empty(), ...rest, activeTools: { ...resumedTools, ...rest.activeTools } };
}

export const SubagentSlots = defineDoc<SubagentSlotsDoc>({
  kind: "conclave.subagent_slots",
  version: 2,
  scope: "session",
  initial: empty,
  migrate: fromVersion1,
  // Checkpoint on idle/empty or every 32 deltas instead of rewriting+fsyncing .reclaim on every tool start/finish.
  checkpointWhen: (value, _ops, info) =>
    info.deltasSinceBase >= 32 ||
    (value.active.length === 0 && value.parked.length === 0 && value.waiting.length === 0),
});

export const SlotGranted = defineSignal({
  name: "conclave.subagent_slot",
  version: 1,
  schema: obj({ granted: bool() }),
});

/** The limit in force: what the caller set, else CONCLAVE_MAX_CONCURRENT_SUBAGENTS, else 3. Never below 1. */
export function subagentLimit(configured?: number): number {
  const n = Math.floor(configured ?? Number(process.env.CONCLAVE_MAX_CONCURRENT_SUBAGENTS?.trim() || 3));
  return Number.isFinite(n) ? Math.max(1, n) : 3;
}

function without(list: readonly string[], id: string): string[] {
  return list.filter((x) => x !== id);
}

function withId(list: readonly string[], id: string): string[] {
  return list.includes(id) ? [...list] : [...list, id];
}

function setTools(map: Record<string, string[]>, delegateId: string, tools: string[]): void {
  if (tools.length) map[delegateId] = tools;
  else delete map[delegateId];
}

type Settled = { slots: SubagentSlotsDoc; granted: SlotWaiter[] };

/**
 * Apply `change`, then bring the slots in line with the tasks that are still live and hand out what is free.
 *
 * `self` is the task whose commit this is: it learns of its own grant from the result, so it needs no signal.
 *
 * Tx rules this relies on: every task is read before the first signal, because a delivered signal is a table write and
 * reads after one throw `ReadAfterWrite`; and the signals start together, because a second one started later is a read too.
 * For the same reason a caller's commit must not write a table before calling this.
 */
async function changeSlots(
  tx: Tx,
  max: number,
  self: string | undefined,
  change: (slots: SubagentSlotsDoc) => void,
): Promise<Settled> {
  const doc = await tx.doc(SubagentSlots);
  const slots = JSON.parse(JSON.stringify(doc)) as SubagentSlotsDoc;
  change(slots);

  const ids = new Set([
    ...slots.active,
    ...slots.parked,
    ...Object.entries(slots.parkedTools).flat(2),
    ...Object.entries(slots.activeTools).flat(2),
    ...slots.waiting.flatMap((w) => [w.taskId, w.delegateId]),
  ]);
  const tasks = new Map(await Promise.all([...ids].map(async (id) => [id, await tx.task(Number(id) as TaskId)] as const)));
  const live = (id: string) => (tasks.get(id)?.state.status ?? "terminal") !== "terminal";
  /** Whether the task can still run code: a `completing` one has its outcome and only waits for what it owns. */
  const running = (id: string) => live(id) && tasks.get(id)!.state.status !== "completing";

  slots.active = slots.active.filter(live);
  slots.parked = slots.parked.filter(live);
  for (const map of [slots.parkedTools, slots.activeTools]) {
    for (const [delegateId, tools] of Object.entries(map)) {
      setTools(map, delegateId, live(delegateId) ? tools.filter(running) : []);
    }
  }
  slots.waiting = slots.waiting.filter(
    (w) => live(w.delegateId) && running(w.taskId) && !tasks.get(w.taskId)!.abortRequested,
  );

  // A subagent waiting for an approval holds no slot, unless another of its calls is running.
  for (const delegateId of Object.keys(slots.parkedTools)) {
    if (slots.activeTools[delegateId]) continue;
    slots.active = without(slots.active, delegateId);
    slots.parked = withId(slots.parked, delegateId);
  }
  // One whose parked call ended some other way (a crash interrupted it) is working again, so it counts, even over the limit.
  for (const delegateId of [...slots.parked]) {
    if (slots.parkedTools[delegateId] || slots.waiting.some((w) => w.delegateId === delegateId)) continue;
    slots.parked = without(slots.parked, delegateId);
    slots.active = withId(slots.active, delegateId);
  }

  // Everyone whose subagent already holds a slot goes on, wherever they stand in line: the slot is only given back once
  // they have run. The others take the free slots in order.
  const granted: SlotWaiter[] = [];
  const grant = (w: SlotWaiter) => {
    granted.push(w);
    slots.waiting = slots.waiting.filter((x) => x !== w);
    slots.parked = without(slots.parked, w.delegateId);
    slots.active = withId(slots.active, w.delegateId);
    if (w.taskId !== w.delegateId) {
      setTools(slots.activeTools, w.delegateId, withId(slots.activeTools[w.delegateId] ?? [], w.taskId));
    }
  };
  for (const w of [...slots.waiting]) {
    if (slots.active.includes(w.delegateId) || slots.active.length < max) grant(w);
  }

  // A refused delivery needs no handling: only tasks that can take one are still in line, and were one to end anyway, its
  // entries are dropped by the next change like those of any other task that is gone.
  await Promise.all(
    granted
      .filter((w) => w.taskId !== self)
      .map((w) => tx.signal(Number(w.taskId) as TaskId, SlotGranted, w.signalKey, { granted: true })),
  );

  for (const key of ["active", "parked", "parkedTools", "activeTools", "waiting"] as const) {
    if (JSON.stringify(doc[key]) !== JSON.stringify(slots[key])) Object.assign(doc, { [key]: slots[key] });
  }
  return { slots, granted };
}

/**
 * Ask for a slot for `delegateId` on behalf of `taskId`. Returns undefined once it is held, else the signal key to sleep
 * on. A call that already waits keeps its place and its key, so a rerun after a crash is harmless.
 */
export async function acquireSlot(
  tx: Tx,
  max: number,
  waiter: SlotWaiter,
): Promise<string | undefined> {
  const { slots } = await changeSlots(tx, max, waiter.taskId, (s) => {
    const { taskId, delegateId } = waiter;
    if (taskId !== delegateId) setTools(s.parkedTools, delegateId, without(s.parkedTools[delegateId] ?? [], taskId));
    if (!s.waiting.some((w) => w.taskId === taskId)) s.waiting.push(waiter);
  });
  return slots.waiting.find((w) => w.taskId === waiter.taskId)?.signalKey;
}

/** The subagent is over (or never started): forget all of it. */
export async function releaseSlot(tx: Tx, max: number, delegateId: string): Promise<void> {
  await changeSlots(tx, max, delegateId, (s) => {
    s.active = without(s.active, delegateId);
    s.parked = without(s.parked, delegateId);
    delete s.parkedTools[delegateId];
    delete s.activeTools[delegateId];
    s.waiting = s.waiting.filter((w) => w.delegateId !== delegateId);
  });
}

/**
 * A subagent's tool call is about to run, for the first time or after an approval. Returns undefined once it may, else the
 * signal key to sleep on: its subagent gave its slot up, because the call that got there first waits for an approval.
 */
export async function startTool(
  tx: Tx,
  max: number,
  delegateId: string,
  toolTaskId: string,
  signalKey = `start:${toolTaskId}`,
): Promise<string | undefined> {
  return acquireSlot(tx, max, { taskId: toolTaskId, signalKey, delegateId });
}

/** A subagent's tool call is about to wait for an approval. Returns whether the subagent gave up its slot. */
export async function parkSlot(tx: Tx, max: number, delegateId: string, toolTaskId: string): Promise<boolean> {
  const { slots } = await changeSlots(tx, max, toolTaskId, (s) => {
    setTools(s.activeTools, delegateId, without(s.activeTools[delegateId] ?? [], toolTaskId));
    setTools(s.parkedTools, delegateId, withId(s.parkedTools[delegateId] ?? [], toolTaskId));
  });
  return slots.parked.includes(delegateId);
}

/**
 * A subagent's tool call has run. If all its other calls that are left wait for an approval, the subagent has nothing to do
 * until then, so its slot goes back. Returns whether it did.
 */
export async function finishTool(tx: Tx, max: number, delegateId: string, toolTaskId: string): Promise<boolean> {
  const { slots } = await changeSlots(tx, max, toolTaskId, (s) => {
    setTools(s.activeTools, delegateId, without(s.activeTools[delegateId] ?? [], toolTaskId));
  });
  return slots.parked.includes(delegateId);
}

/** Drop what ended without a word and hand out the free slots. Returns how many calls that woke. */
export async function settleSlots(tx: Tx, max: number): Promise<number> {
  return (await changeSlots(tx, max, undefined, () => undefined)).granted.length;
}
