export type Task = {
  task_id: string;
  space_id: string;
  epoch: number;
  requested_by: string;
  agent_role: string;
  agent_version: number;
  parent_task_id: string | null;
  title?: string;
  root_task_id: string;
  scope: string[];
  status: string;
  token_budget?: number | null;
  purpose?: string;
  purpose_ref?: string | null;
  result_schema?: Record<string, unknown> | null;
  workflow_id?: string | null;
  workflow_instructions?: string | null;
  workflow_write_policy?: string | null;
  workflow_output_mode?: string | null;
  auto_title?: boolean;
  can_ask?: boolean;
};

export type FakeQuestion = {
  question_id: string;
  task_id: string;
  call_id: string;
  workflow_id: string;
  question: Record<string, unknown>;
  status: string;
  settled: Record<string, unknown>;
  expires_at: string;
};

export type FakeMemoryPack = {
  standing_corrections: Array<{
    memory_id: string;
    scope: string;
    kind: string;
    authority: string;
    title: string;
    body: string;
    subject_key?: string;
  }>;
  active_directives: Array<{
    memory_id: string;
    scope: string;
    kind: string;
    authority: string;
    title: string;
    body: string;
    subject_key?: string;
  }>;
  pinned_room_notes: Array<{
    memory_id: string;
    scope: string;
    kind: string;
    authority: string;
    title: string;
    body: string;
    created_by?: string;
    created_by_name?: string;
    truncated?: boolean;
  }>;
  directory: Array<{
    memory_id: string;
    scope: string;
    kind: string;
    authority: string;
    title: string;
    subject_key?: string;
  }>;
  recalled: Array<{
    memory_id: string;
    scope: string;
    kind: string;
    authority: string;
    title: string;
    body: string;
    subject_key?: string;
  }>;
  eligible_count: number;
  has_restricted_discoverable: boolean;
  autonomous_memory_enabled?: boolean;
};

export type FakeSkill = {
  skill_id: string;
  slug: string;
  scope: string;
  kind: string;
  name: string;
  description: string;
  instructions: string;
  preferred_role: string;
  tags: string[];
};

export type FakeArtifact = {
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
  inline_content: string;
};

export type FakePlaybook = {
  playbook_id: string;
  division_id: string | null;
  space_id: string;
  slug: string;
  name: string;
  version: number;
  prompt_template: string;
  role: string;
  schedule_cron: string | null;
  schedule_timezone: string;
  schedule_enabled: boolean;
};

export type FakeScenario = {
  scenario_id: string;
  artifact_id: string;
  series_id: string;
  version: number;
  title: string;
  url: string;
  document: Record<string, unknown>;
  results: { name: string; label: string; value: number; text: string; tone: string }[];
  label_ids: number[];
};

export type FakeDiagram = {
  diagram_id: string;
  artifact_id: string;
  series_id: string;
  version: number;
  title: string;
  description: string;
  url: string;
  summary: {
    nodes: Record<string, unknown>[];
    edges: Record<string, unknown>[];
    node_count: number;
    edge_count: number;
  };
  label_ids: number[];
  has_unsaved_live_edits?: boolean;
};

export type FakeCalculator = {
  required_for?: string[];
  source: "library" | "room";
  calc_id?: string;
  slug?: string;
  scope: string;
  scope_label?: string;
  version: number;
  title: string;
  when_to_use?: string;
};
