import { defineDoc, defineSignal, type JsonObject, type TaskId, type Tx } from "@earendil-works/pi-durable";
import { bool, obj } from "@earendil-works/pi-schema";

export type SlotWaiter = {
  taskId: string;
  signalKey: string;
  delegateId: string;
};

export type SubagentSlotsDoc = {
  active: string[];
  parked: string[];
  parkedTools: Record<string, string[]>;
  activeTools: Record<string, string[]>;
  waiting: SlotWaiter[];
};

const empty = (): SubagentSlotsDoc => ({
  active: [],
  parked: [],
  parkedTools: {},
  activeTools: {},
  waiting: [],
});

function fromVersion1(value: JsonObject): SubagentSlotsDoc {
  const { resumedTools, ...rest } = value as Partial<SubagentSlotsDoc> & {
    resumedTools?: Record<string, string[]>;
  };
  return { ...empty(), ...rest, activeTools: { ...resumedTools, ...rest.activeTools } };
}

export const SubagentSlots = defineDoc<SubagentSlotsDoc>({
  kind: "conclave.subagent_slots",
  version: 2,
  scope: "session",
  initial: empty,
  migrate: fromVersion1,
  checkpointWhen: (value, _ops, info) =>
    info.deltasSinceBase >= 32 ||
    (value.active.length === 0 && value.parked.length === 0 && value.waiting.length === 0),
});

export const SlotGranted = defineSignal({
  name: "conclave.subagent_slot",
  version: 1,
  schema: obj({ granted: bool() }),
});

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
  const tasks = new Map(
    await Promise.all([...ids].map(async (id) => [id, await tx.task(Number(id) as TaskId)] as const)),
  );
  const live = (id: string) => (tasks.get(id)?.state.status ?? "terminal") !== "terminal";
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

  for (const delegateId of Object.keys(slots.parkedTools)) {
    if (slots.activeTools[delegateId]) continue;
    slots.active = without(slots.active, delegateId);
    slots.parked = withId(slots.parked, delegateId);
  }
  for (const delegateId of [...slots.parked]) {
    if (slots.parkedTools[delegateId] || slots.waiting.some((w) => w.delegateId === delegateId)) continue;
    slots.parked = without(slots.parked, delegateId);
    slots.active = withId(slots.active, delegateId);
  }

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

export async function acquireSlot(tx: Tx, max: number, waiter: SlotWaiter): Promise<string | undefined> {
  const { slots } = await changeSlots(tx, max, waiter.taskId, (s) => {
    const { taskId, delegateId } = waiter;
    if (taskId !== delegateId)
      setTools(s.parkedTools, delegateId, without(s.parkedTools[delegateId] ?? [], taskId));
    if (!s.waiting.some((w) => w.taskId === taskId)) s.waiting.push(waiter);
  });
  return slots.waiting.find((w) => w.taskId === waiter.taskId)?.signalKey;
}

export async function releaseSlot(tx: Tx, max: number, delegateId: string): Promise<void> {
  await changeSlots(tx, max, delegateId, (s) => {
    s.active = without(s.active, delegateId);
    s.parked = without(s.parked, delegateId);
    delete s.parkedTools[delegateId];
    delete s.activeTools[delegateId];
    s.waiting = s.waiting.filter((w) => w.delegateId !== delegateId);
  });
}

export async function startTool(
  tx: Tx,
  max: number,
  delegateId: string,
  toolTaskId: string,
  signalKey = `start:${toolTaskId}`,
): Promise<string | undefined> {
  return acquireSlot(tx, max, { taskId: toolTaskId, signalKey, delegateId });
}

export async function parkSlot(
  tx: Tx,
  max: number,
  delegateId: string,
  toolTaskId: string,
): Promise<boolean> {
  const { slots } = await changeSlots(tx, max, toolTaskId, (s) => {
    setTools(s.activeTools, delegateId, without(s.activeTools[delegateId] ?? [], toolTaskId));
    setTools(s.parkedTools, delegateId, withId(s.parkedTools[delegateId] ?? [], toolTaskId));
  });
  return slots.parked.includes(delegateId);
}

export async function finishTool(
  tx: Tx,
  max: number,
  delegateId: string,
  toolTaskId: string,
): Promise<boolean> {
  const { slots } = await changeSlots(tx, max, toolTaskId, (s) => {
    setTools(s.activeTools, delegateId, without(s.activeTools[delegateId] ?? [], toolTaskId));
  });
  return slots.parked.includes(delegateId);
}

export async function settleSlots(tx: Tx, max: number): Promise<number> {
  return (await changeSlots(tx, max, undefined, () => undefined)).granted.length;
}
