import type { TaskMemoryContextPack, ExtractedMemoryItem } from "../records/memory.ts";
import { CoreLaunchCalls } from "./launches.ts";

export class CoreMemoryCalls extends CoreLaunchCalls {
  getTaskMemoryContext(taskId: string, prompt: string): Promise<TaskMemoryContextPack> {
    return this.ok("POST", `/v1/tasks/${encodeURIComponent(taskId)}/memories/context`, { prompt });
  }

  searchTaskMemories(
    taskId: string,
    body: { query?: string; scope?: string; kind?: string; limit?: number },
  ): Promise<{
    memories: Array<{
      memory_id: string;
      scope: string;
      kind: string;
      authority: "directive" | "data";
      subject_key: string;
      title: string;
      body: string;
      truncated: boolean;
      untrusted: boolean;
      score: number;
    }>;
    total_eligible: number;
  }> {
    return this.ok("POST", `/v1/tasks/${encodeURIComponent(taskId)}/memories/search`, body);
  }

  rememberTaskMemory(
    taskId: string,
    body: {
      call_id: string;
      scope: "session" | "personal";
      kind: "correction" | "preference" | "procedure" | "decision" | "fact" | "reference";
      title?: string;
      body: string;
      subject_key?: string;
      keywords?: string[];
      quote?: string;
      source_message_id?: string;
      source_steer_id?: string;
      explicit_permanent?: boolean;
    },
  ): Promise<Record<string, unknown>> {
    return this.ok("POST", `/v1/tasks/${encodeURIComponent(taskId)}/memories/remember`, body);
  }

  updateTaskMemory(
    taskId: string,
    memoryId: string,
    body: {
      call_id: string;
      title?: string;
      body: string;
      keywords?: string[];
      quote?: string;
      source_message_id?: string;
      rationale?: string;
    },
  ): Promise<Record<string, unknown>> {
    return this.ok(
      "POST",
      `/v1/tasks/${encodeURIComponent(taskId)}/memories/${encodeURIComponent(memoryId)}/update`,
      body,
    );
  }

  requestMemoryRemoval(
    taskId: string,
    memoryId: string,
    body: { call_id: string; rationale?: string },
  ): Promise<Record<string, unknown>> {
    return this.ok(
      "POST",
      `/v1/tasks/${encodeURIComponent(taskId)}/memories/${encodeURIComponent(memoryId)}/request-removal`,
      body,
    );
  }

  getMemoryExtractContext(
    taskId: string,
    timeoutMs = 5000,
  ): Promise<{
    eligible: boolean;
    message_id?: string | null;
    prompt: string;
    steers: Array<{ message_id: string; steer_id?: string | null; text: string }>;
  }> {
    return this.ok(
      "GET",
      `/v1/tasks/${encodeURIComponent(taskId)}/memories/extract-context`,
      undefined,
      timeoutMs,
    );
  }

  ingestExtractedMemories(
    taskId: string,
    items: readonly ExtractedMemoryItem[],
    extractKey?: string,
    timeoutMs = 10000,
  ): Promise<{ saved: Record<string, unknown>[]; skipped: number }> {
    return this.ok(
      "POST",
      `/v1/tasks/${encodeURIComponent(taskId)}/memories/extract`,
      { items, ...(extractKey ? { extract_key: extractKey } : {}) },
      timeoutMs,
    );
  }

  listTaskCorrections(taskId: string): Promise<{
    corrections: Array<{ memory_id: string; title: string; body: string; subject_key?: string }>;
  }> {
    return this.ok("GET", `/v1/tasks/${encodeURIComponent(taskId)}/memories/corrections`);
  }

  async listTaskMemories(
    taskId: string,
    limit = 10,
  ): Promise<{
    memories: {
      memory_id: string;
      title: string;
      body: string;
      created_by: string;
      created_by_name?: string;
      created_at?: string;
    }[];
    total_count: number;
    truncated: boolean;
  }> {
    const raw = await this.ok<
      | {
          memories: {
            memory_id: string;
            title: string;
            body: string;
            created_by: string;
            created_by_name?: string;
            created_at?: string;
          }[];
          total_count: number;
          truncated: boolean;
        }
      | {
          memory_id: string;
          title: string;
          body: string;
          created_by: string;
          created_by_name?: string;
          created_at?: string;
        }[]
    >("GET", `/v1/tasks/${taskId}/memories?limit=${encodeURIComponent(String(limit))}`);
    if (Array.isArray(raw)) {
      return { memories: raw, total_count: raw.length, truncated: false };
    }
    return {
      memories: raw.memories ?? [],
      total_count: raw.total_count ?? raw.memories?.length ?? 0,
      truncated: Boolean(raw.truncated),
    };
  }

  readTaskMemory(
    taskId: string,
    memoryId: string,
  ): Promise<{
    memory_id: string;
    title: string;
    body: string;
    created_by: string;
    created_by_name?: string;
    created_at?: string;
  }> {
    return this.ok("GET", `/v1/tasks/${taskId}/memories/${encodeURIComponent(memoryId)}`);
  }
}
