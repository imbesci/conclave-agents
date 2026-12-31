export type RoomArtifactVersion = {
  artifact_id: string;
  series_id: string;
  version: number;
  parent_artifact_id: string | null;
  name: string;
  title: string;
  kind: string;
  render_mode: string;
  mime_type: string;
  size_bytes: number;
  label_ids: number[];
  content_sha256: string;
};

export type RoomFileRecord = {
  artifact_id: string;
  name: string;
  kind: string;
  size_bytes: number | null;
  page_count: number | null;
  uploaded_by: string | null;
  meta?: Record<string, unknown>;
  text_state?: string;
  notice?: string;
};

export type TaskHistoryTurn = {
  message_id: string;
  role: "user" | "assistant";
  author: string;
  author_name: string;
  text: string;
  created_at: string;
  trusted_requester?: boolean;
  is_steer?: boolean;
  to_people?: boolean;
};

export type TaskSkillRecord = {
  skill_id: string;
  slug: string;
  scope: string;
  kind: string;
  name: string;
  description: string;
  preferred_role: string;
  tags: string[];
};
