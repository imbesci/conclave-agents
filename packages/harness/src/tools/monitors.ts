/** Monitors from a conversation: set one up, list them, pause one. Core checks every argument and who may do what. */
import { arr, bool, int, obj, oneOf, opt, str } from "@earendil-works/pi-schema";

import { type CoreClient, CoreHttpError } from "../core.ts";
import type { FeatureTool } from "./index.ts";

type Announced = { monitor_id: string; name: string; state: string; link: string };
type Created = Announced & {
  needs_confirmation: boolean;
  first_readings?: { subject: string; figure: string; value: string; already_true: string[] }[];
  readings_not_confirmed?: { subject: string; figure: string; problem: string }[];
};
type Listed = { monitors: (Announced & { latest: string[]; breaches: number })[]; label_ids: number[] };

/** Core's own sentence about what is wrong, without the request around it, for the model and the activity log. */
async function ask<T>(core: CoreClient, taskId: string, method: "GET" | "POST", path: string, body?: unknown): Promise<T> {
  try {
    return await core.taskCall<T>(taskId, method, path, body);
  } catch (err) {
    if (err instanceof CoreHttpError && err.status !== 409 && typeof err.detail === "string") throw new Error(err.detail);
    throw err;
  }
}

const condition = obj({
  type: oneOf(["below", "above", "crosses", "change", "becomes", "any_change", "new_document"] as const, {
    description:
      "below, above, crosses: needs limit. change: needs by. becomes: needs value. any_change, new_document: need nothing more",
  }),
  subject: opt(str({ description: "Only for this subject, by name. Leave out for all of them", maxLength: 120 })),
  figure: opt(str({ description: "Only for this figure, by name. Leave out for all of them", maxLength: 120 })),
  limit: opt(str({ description: "With its unit: 10%, 4.5x, $250m, 50 bps, BB-", maxLength: 40 })),
  by: opt(str({ description: "How big a change matters: 5%, 0.25x, $10m", maxLength: 40 })),
  relative: opt(bool({ description: "true when `by` is a percentage of the value itself, not percentage points" })),
  since: opt(oneOf(["last", "baseline"] as const, { description: "Since the last check (the default) or the start" })),
  direction: opt(oneOf(["either", "up", "down"] as const)),
  value: opt(str({ description: "The value it becomes", maxLength: 120 })),
});

const reading = obj({
  subject: str({ maxLength: 120 }),
  figure: str({ maxLength: 120 }),
  value: str({ description: "Exactly as the source writes it", maxLength: 200 }),
  unit: opt(str({ description: "%, bps, x, USD, $M ... when the value leaves it out", maxLength: 20 })),
  as_of: opt(str({ description: "The date it applies to, as the source writes it", maxLength: 60 })),
  server: oneOf(["store1", "docs", "room_files", "crm"] as const),
  source_id: opt(str({ description: "The id of the record, passage or file you read it from. Leave out for a total", maxLength: 300 })),
  field: opt(str({ description: "Warehouse only: the field that holds the value", maxLength: 80 })),
  group: opt(str({ description: "Warehouse totals only: the group's name", maxLength: 120 })),
  quote: opt(str({ description: "Documents and files: the words around the value, copied exactly", maxLength: 600 })),
});

const create: FeatureTool = {
  name: "monitors.create",
  description:
    "Set up a monitor that checks figures or facts on a timer and when files, documents or data change, and tells people " +
    "when a condition becomes true. Use it when the person asks to be told, alerted or kept posted about something. " +
    "Look the current value up first and pass it in `readings`. Several subjects make a watchlist. Only people in this " +
    "conversation can be told. Returns a link; if needs_confirmation is true, it starts once the person confirms it.",
  parameters: obj({
    name: str({ description: "Short, such as Northwind headroom", maxLength: 120 }),
    subjects: arr(str({ maxLength: 120 }), { description: "Company, fund or topic names", maxItems: 20 }),
    figures: opt(
      arr(
        obj({
          name: str({ description: "Such as Covenant headroom", maxLength: 120 }),
          note: opt(str({ description: "Which test, period or facility, if it could be mistaken", maxLength: 300 })),
        }),
        { description: "Leave out only when watching for new documents", maxItems: 8 },
      ),
    ),
    conditions: arr(condition, { description: "Tell people when any of these becomes true", maxItems: 20 }),
    schedule: opt(
      obj({
        every: oneOf(["none", "hour", "day", "weekday", "week", "month"] as const),
        time: opt(str({ description: "24-hour HH:MM, 08:00 if not given", maxLength: 5 })),
        day: opt(int({ description: "week: 0 is Sunday. month: 1 to 28" })),
        timezone: opt(str({ description: "Such as America/New_York", maxLength: 64 })),
      }),
    ),
    on_changes: opt(
      arr(oneOf(["files", "documents", "data"] as const), {
        description: "Also check when files here, library documents, or warehouse and client records change",
        maxItems: 3,
      }),
    ),
    tell: opt(oneOf(["people", "everyone"] as const, { description: "everyone: all members of this conversation" })),
    tell_people: opt(arr(str({ maxLength: 120 }), { description: "User ids; the person asking if left out", maxItems: 50 })),
    post_in_room: opt(bool({ description: "Also post alerts in the conversation" })),
    readings: opt(arr(reading, { description: "Current values you just looked up", maxItems: 40 })),
  }),
  replay: "safe", // core recognises the call and returns the monitor it already made
  label: (a) => `Set up monitor: ${String(a.name ?? "")}`,
  run: async ({ core, task, callId }, args) => {
    const watch = { schedule: { every: "weekday" }, on_changes: ["files", "documents", "data"] };
    const given = args.schedule !== undefined || args.on_changes !== undefined ? {} : watch;
    const made = await ask<Created>(core, task.taskId, "POST", "/monitors", { ...given, ...args, call_id: callId });
    return { value: made, detail: made.needs_confirmation ? "Waiting for the person to confirm" : "Watching" };
  },
};

const list: FeatureTool = {
  name: "monitors.list",
  description: "List this conversation's monitors with their latest values, conditions, state and link.",
  parameters: obj({}),
  replay: "safe",
  label: () => "List monitors",
  run: async ({ core, task }) => {
    const out = await ask<Listed>(core, task.taskId, "GET", "/monitors");
    const n = out.monitors.length;
    return { value: out.monitors, detail: n === 1 ? "1 monitor" : `${n} monitors`, labelIds: out.label_ids };
  },
};

const pause: FeatureTool = {
  name: "monitors.pause",
  description: "Pause one monitor by id, when the person asks. Find the id with monitors__list. They can resume it on its page.",
  parameters: obj({ monitor_id: str({ maxLength: 80 }) }),
  replay: "safe",
  label: () => "Pause monitor",
  run: async ({ core, task }, args) => {
    const path = `/monitors/${encodeURIComponent(String(args.monitor_id))}/pause`;
    const out = await ask<Announced>(core, task.taskId, "POST", path, {});
    return { value: out, detail: out.name };
  },
};

export const monitorTools: FeatureTool[] = [create, list, pause];
