export type TaskRecord = {
  task_id: string;
  space_id: string;
  epoch: number;
  requested_by: string;
  agent_role: string;
  agent_version: number;
  parent_task_id: string | null;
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
  disabled_feature_tools?: string[];
  unattended?: boolean;
};

export type QuestionOutcome = {
  question_id: string;
  status: "pending" | "answered" | "expired" | "withdrawn" | "cancelled";
  expires_at: string;
  question?: string;
  go_on?: boolean;
  answered_by?: string;
  answer?: string | null;
  note?: string;
};

export type QuestionWake = {
  question_id: string;
  task_id: string;
  call_id: string;
  workflow_id: string;
  traceparent?: string | null;
};

export type LaunchSpec = {
  launch_id: string;
  task_id: string;
  prompt: string;
  model_id?: string | null;
  thinking_level?: string | null;
  budget_ms?: number | null;
  traceparent?: string | null;
};

export type PlaybookRecord = {
  playbook_id: string;
  division_id: string | null;
  space_id: string | null;
  slug: string;
  name: string;
  version: number;
  prompt_template: string;
  role: string;
  schedule_cron: string | null;
  schedule_timezone?: string;
  schedule_enabled: boolean;
  diff_threshold_pct?: number;
  updated_at?: string;
};

export type SupervisedWork = { kind: string; id: string; rev: string };

export type PlaybookTriggerResult =
  | { skipped: true; reason: string; busy?: boolean }
  | {
      skipped: false;
      run_id: string;
      playbook_id: string;
      task_id: string;
      space_id: string;
      epoch: number;
      prompt: string;
      role: string;
      allowed_tools: string[];
    };
