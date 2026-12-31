import type { ApprovalStage } from "./approvals.ts";
export type MemoryChangeRequestRecord = {
  request_id: string;
  request_kind: "remove_active" | "upgrade_room_directive" | "publish_space" | "publish_division";
  source_memory_id?: string | null;
  source_scope: string;
  target_scope?: "space" | "division" | null;
  target_space_id?: string | null;
  target_division_id?: string | null;
  target_authority: "directive" | "data";
  target_kind?: string;
  snapshot_title?: string;
  snapshot_body?: string;
  snapshot_sha256: string;
  rationale?: string;
  requested_by?: string;
  untrusted_source?: boolean;
  stages: Array<ApprovalStage>;
  current_stage: number;
  reminder_hours?: number;
  ttl_hours?: number;
  status: "pending" | "approved" | "applied" | "declined" | "expired" | "cancelled";
  decision_reason?: string | null;
  applied_memory_id?: string | null;
  applied_at?: string | null;
  created_at?: string | null;
};

export type RuntimeMemoryEntry = {
  memory_id: string;
  scope: string;
  kind: string;
  authority: "directive" | "data";
  subject_key?: string;
  title: string;
  body: string;
  created_by: string;
  created_by_name?: string;
  created_at?: string;
  truncated?: boolean;
  pinned?: boolean;
  score?: number;
};

export type TaskMemoryContextPack = {
  standing_corrections: RuntimeMemoryEntry[];
  active_directives: RuntimeMemoryEntry[];
  pinned_room_notes: RuntimeMemoryEntry[];
  directory: Array<{
    memory_id: string;
    scope: string;
    kind: string;
    authority: "directive" | "data";
    subject_key: string;
    title: string;
  }>;
  recalled: RuntimeMemoryEntry[];
  eligible_count: number;
  has_restricted_discoverable: boolean;
  autonomous_memory_enabled?: boolean;
};

export type ExtractedMemoryItem = {
  scope: "session" | "personal";
  kind: "correction" | "preference" | "procedure" | "decision" | "fact" | "reference";
  title: string;
  body: string;
  subject_key?: string;
  keywords?: string[];
  quote: string;
  source_message_id?: string;
  source_steer_id?: string;
  explicit_permanent?: boolean;
};

export type TaskMemoryRecord = {
  memory_id: string;
  title: string;
  body: string;
  created_by: string;
  created_by_name?: string;
  created_at?: string;
};
