import type { RoomFileRecord } from "../records/rooms.ts";
import type { TaskSkillRecord } from "../records/rooms.ts";
import type { RoomArtifactVersion } from "../records/rooms.ts";
import type { TaskHistoryTurn } from "../records/rooms.ts";
import type {
  TaskCalculatorCatalogItem,
  TaskSlidePackCatalogItem,
  MissingHouseFigure,
} from "../records/calculators.ts";
import { CoreMemoryCalls } from "./memory.ts";

export class CoreRoomCalls extends CoreMemoryCalls {
  listTaskCalculators(taskId: string): Promise<TaskCalculatorCatalogItem[]> {
    return this.ok("GET", `/v1/tasks/${encodeURIComponent(taskId)}/calculators`);
  }

  listTaskSlidePacks(taskId: string): Promise<TaskSlidePackCatalogItem[]> {
    return this.ok("GET", `/v1/tasks/${encodeURIComponent(taskId)}/slide-packs?for_prompt=true`);
  }

  async checkHouseFigures(taskId: string, text: string): Promise<MissingHouseFigure[]> {
    const res = await this.ok<{ missing?: MissingHouseFigure[] }>(
      "POST",
      `/v1/tasks/${encodeURIComponent(taskId)}/calculators/check`,
      { text },
    );
    return res.missing ?? [];
  }

  listRoomFiles(taskId: string): Promise<RoomFileRecord[]> {
    return this.ok("GET", `/v1/tasks/${taskId}/room-files`);
  }

  searchRoomFiles(
    taskId: string,
    body: { query?: string; artifact_id?: string; k?: number },
  ): Promise<{ items: Record<string, unknown>[]; text_state?: string; notice?: string }> {
    return this.ok("POST", `/v1/tasks/${taskId}/room-files/search`, body);
  }

  readRoomFile(
    taskId: string,
    body: {
      artifact_id: string;
      page?: number;
      to_page?: number;
      sheet?: string;
      from_section?: number;
    },
  ): Promise<Record<string, unknown>> {
    return this.ok("POST", `/v1/tasks/${taskId}/room-files/read`, body);
  }

  listTaskSkills(taskId: string): Promise<TaskSkillRecord[]> {
    return this.ok("GET", `/v1/tasks/${taskId}/skills`);
  }

  loadTaskSkill(
    taskId: string,
    body: { slug?: string; skill_id?: string },
  ): Promise<{
    skill_id: string;
    slug: string;
    name: string;
    description: string;
    instructions: string;
    parameters?: Record<string, unknown>[];
    preferred_role: string;
  }> {
    return this.ok("POST", `/v1/tasks/${taskId}/skills/load`, body);
  }

  readTaskArtifact(
    taskId: string,
    artifactId: string,
  ): Promise<{
    artifact_id: string;
    series_id: string;
    version: number;
    title: string;
    name: string;
    render_mode: string;
    content_sha256: string;
    inline_content: string | null;
    open_comments: {
      comment_id: string;
      author: string;
      author_name?: string;
      anchor: Record<string, unknown>;
      body: string;
    }[];
    chunks: {
      chunk_id: string;
      page: number | null;
      ord: number;
      heading: string;
      text: string;
    }[];
    label_ids: number[];
  }> {
    return this.ok("GET", `/v1/tasks/${taskId}/artifacts/${encodeURIComponent(artifactId)}`);
  }

  createTaskArtifact(
    taskId: string,
    body: {
      render_mode: "chart" | "html" | "svg" | "mermaid" | "markdown";
      title: string;
      content: string;
      name?: string;
      series_id?: string;
      parent_artifact_id?: string;
      summary?: string;
    },
  ): Promise<RoomArtifactVersion> {
    return this.ok("POST", `/v1/tasks/${taskId}/artifacts`, body);
  }

  reviseTaskArtifact(
    taskId: string,
    artifactId: string,
    body: {
      edits?: { find: string; replace: string }[];
      content?: string;
      title?: string;
      summary?: string;
    },
  ): Promise<RoomArtifactVersion> {
    return this.ok("POST", `/v1/tasks/${taskId}/artifacts/${encodeURIComponent(artifactId)}/revise`, body);
  }

  listTaskHistory(
    taskId: string,
    limit = 24,
  ): Promise<{
    turns: TaskHistoryTurn[];
    truncated: boolean;
    earlier_messages_hidden?: boolean;
  }> {
    return this.ok("GET", `/v1/tasks/${taskId}/history?limit=${Math.max(1, Math.min(limit, 32))}`);
  }

  postMessage(
    spaceId: string,
    body: Record<string, unknown>,
    author: string,
    kind: string,
    taskId?: string,
  ): Promise<unknown> {
    return this.ok("POST", `/v1/spaces/${spaceId}/messages`, {
      author,
      kind,
      body,
      task_id: taskId,
    });
  }
}
