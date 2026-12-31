import type { StreamEvent } from "../../core/records/stream-events.ts";
import { EPHEMERAL_STREAM_KINDS } from "./events.ts";

export class StreamCoalescer {
  private readonly send: (taskId: string, event: StreamEvent) => Promise<void>;
  private readonly queue: Array<{ taskId: string; event: StreamEvent; done: Array<() => void> }> = [];
  private active?: Promise<void>;
  private dispatchedText = new Map<string, string>();
  private dispatchedThinking = new Map<string, string>();

  constructor(send: (taskId: string, event: StreamEvent) => Promise<void>) {
    this.send = send;
  }

  enqueue(taskId: string, event: StreamEvent): Promise<void> {
    let resolveEvent!: () => void;
    const eventDone = new Promise<void>((r) => {
      resolveEvent = r;
    });
    const done: Array<() => void> = [resolveEvent];
    if (event.kind === "activity") {
      for (let i = this.queue.length - 1; i >= 0; i--) {
        if (this.queue[i]!.taskId === taskId && this.queue[i]!.event.kind === "writing") {
          const [removed] = this.queue.splice(i, 1);
          for (const fn of removed!.done) fn();
        }
      }
      this.queue.push({ taskId, event, done });
    } else if (event.kind === "clear") {
      this.cancelEphemeral(taskId);
      this.queue.push({ taskId, event, done });
    } else if (EPHEMERAL_STREAM_KINDS.has(event.kind)) {
      for (let i = this.queue.length - 1; i >= 0; i--) {
        const item = this.queue[i]!;
        if (!EPHEMERAL_STREAM_KINDS.has(item.event.kind)) break;
        if (item.taskId === taskId && item.event.kind === event.kind) {
          const [removed] = this.queue.splice(i, 1);
          done.unshift(...removed!.done);
          break;
        }
      }
      this.queue.push({ taskId, event, done });
    } else {
      this.queue.push({ taskId, event, done });
    }
    void this.pump();
    return eventDone;
  }

  cancelEphemeral(taskId?: string): void {
    for (let i = this.queue.length - 1; i >= 0; i--) {
      const item = this.queue[i]!;
      if (EPHEMERAL_STREAM_KINDS.has(item.event.kind) && (taskId === undefined || item.taskId === taskId)) {
        const [removed] = this.queue.splice(i, 1);
        for (const fn of removed!.done) fn();
      }
    }
  }

  async drain(): Promise<void> {
    while (this.active) {
      await this.active;
    }
  }

  private prepareForDispatch(taskId: string, ev: StreamEvent): StreamEvent | undefined {
    if (ev.kind === "clear") {
      this.dispatchedText.delete(taskId);
      this.dispatchedThinking.delete(taskId);
      return ev;
    }
    if (ev.kind === "token" && typeof ev.text === "string") {
      const prev = this.dispatchedText.get(taskId) ?? "";
      if (ev.text === prev && !ev.reset) return undefined;
      const isAppend = !ev.reset && ev.text.startsWith(prev);
      const delta = isAppend ? ev.text.slice(prev.length) : ev.text;
      const reset = Boolean(ev.reset) || (prev.length > 0 && !isAppend);
      this.dispatchedText.set(taskId, ev.text);
      return {
        ...ev,
        text: ev.text,
        delta,
        ...(reset ? { reset: true } : { reset: undefined }),
      };
    }
    if (ev.kind === "thinking" && typeof ev.thinking === "string") {
      const prev = this.dispatchedThinking.get(taskId) ?? "";
      if (ev.thinking === prev && !ev.reset) return undefined;
      const isAppend = !ev.reset && ev.thinking.startsWith(prev);
      const delta = isAppend ? ev.thinking.slice(prev.length) : ev.thinking;
      const reset = Boolean(ev.reset) || (prev.length > 0 && !isAppend);
      this.dispatchedThinking.set(taskId, ev.thinking);
      return {
        ...ev,
        thinking: ev.thinking,
        delta,
        ...(reset ? { reset: true } : { reset: undefined }),
      };
    }
    return ev;
  }

  private pump(): Promise<void> {
    if (!this.active) {
      const run = (async () => {
        while (this.queue.length > 0) {
          const next = this.queue.shift()!;
          const prepared = this.prepareForDispatch(next.taskId, next.event);
          if (prepared) {
            try {
              await this.send(next.taskId, prepared);
            } catch {}
          }
          for (const fn of next.done) fn();
        }
      })();
      const tracked = run.finally(() => {
        if (this.active === tracked) {
          this.active = undefined;
          if (this.queue.length > 0) void this.pump();
        }
      });
      this.active = tracked;
    }
    return this.active;
  }
}
