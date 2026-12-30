/**
 * Reads the data behind one person's widgets again. No model runs.
 *
 * Core says which widgets are due and opens one short task in that person's own workspace, allowed to use `store1.query`
 * and nothing else. Each read then takes a token from the broker and goes to the data source like an agent's would, so the
 * same access rules, read log and audit trail hold. Core stores the answers and ends the task.
 */
import { BrokerUnavailable, type CoreClient, createLogger, type McpBridge, MintDenied, type WidgetReadResult } from "@conclave/harness";

const log = createLogger("conclave.agents.widgets");

const READ_TIMEOUT_MS = 12_000;
/** All reads of one request together: the browser's request ends after 30 s. */
const TOTAL_MS = 20_000;
const MAX_AT_ONCE = 4;

export type WidgetDeps = {
  core: Pick<CoreClient, "beginWidgetReads" | "endWidgetReads" | "mint">;
  bridge: Pick<McpBridge, "call">;
};

type Read = { key: string; server: string; tool: string; args: Record<string, unknown> };

/** What the person is told. The data source's own words are kept only when they say what is wrong with the question. */
function refusal(text: string): { error: string; denied?: boolean } {
  if (/^refused:/i.test(text)) return { error: "You don't have access to this source.", denied: true };
  if (/timed out/i.test(text)) return { error: "This took too long. Narrow it down and try again." };
  const invalid = /^invalid query:\s*(.+)$/is.exec(text);
  if (invalid) return { error: `The source can't answer this: ${invalid[1]!.trim().slice(0, 240)}` };
  return { error: "The source couldn't answer." };
}

async function readOne(deps: WidgetDeps, taskId: string, read: Read, until: number): Promise<WidgetReadResult> {
  const left = until - Date.now();
  if (left < 500) return { key: read.key, error: "The source didn't answer in time." };
  try {
    const token = await deps.core.mint(taskId, `${read.server}.${read.tool}`);
    const res = await deps.bridge.call(read.server, read.tool, read.args, token, Math.min(READ_TIMEOUT_MS, left));
    if (res.isError) return { key: read.key, ...refusal(res.text) };
    const rows = (JSON.parse(res.text) as { items?: unknown }).items;
    if (!Array.isArray(rows)) throw new Error("the answer holds no rows");
    return { key: read.key, rows, label_ids: res.conclave?.label_ids ?? [] };
  } catch (err) {
    if (err instanceof MintDenied) {
      const asks = /requires (human )?approval/.test(err.message);
      const error = asks ? "Your admin asks for an approval each time this source is read, so widgets can't read it." : "You don't have access to this source.";
      return { key: read.key, error, denied: true };
    }
    log.warn(`widget read failed: ${String(err)}`, { event: "widget.read_failed", fields: { task_id: taskId } });
    const away = err instanceof BrokerUnavailable || /timed? ?out|ECONNREFUSED|fetch failed/i.test(String(err));
    return { key: read.key, error: away ? "The source didn't answer in time." : "The source couldn't answer." };
  }
}

/** `{ read }` is how many widgets were read. A preview's answer comes back here and is stored nowhere. */
export async function refreshWidgets(
  deps: WidgetDeps,
  ask: { viewer: string; widget_ids?: string[]; force?: boolean; preview?: unknown },
): Promise<{ read: number; preview?: WidgetReadResult }> {
  const { task_id, reads } = await deps.core.beginWidgetReads(ask);
  if (!task_id) return { read: 0 };
  const results: WidgetReadResult[] = [];
  const waiting = [...reads];
  const until = Date.now() + TOTAL_MS;
  const worker = async () => {
    for (let next = waiting.shift(); next; next = waiting.shift()) results.push(await readOne(deps, task_id, next, until));
  };
  await Promise.all(Array.from({ length: Math.min(MAX_AT_ONCE, reads.length) }, worker));
  await deps.core.endWidgetReads(task_id, results);
  const preview = results.find((r) => r.key === "preview");
  return { read: reads.length, ...(preview ? { preview } : {}) };
}
