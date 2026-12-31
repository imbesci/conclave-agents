export type FeatureRequestRecord = {
  request_id: string;
  feature_key: string;
  feature_name?: string;
  action: string;
  desired_state: Record<string, unknown>;
  reason: string;
  requested_by: string;
  stages: Array<{
    stage: number;
    kind: string;
    id?: string;
    label?: string;
    status: string;
    decided_by?: string | null;
    decided_at?: string | null;
  }>;
  current_stage: number;
  status: "pending" | "approved" | "scheduled" | "applied" | "declined" | "expired" | "cancelled";
  created_at?: string | null;
  scheduled_for?: string | null;
  expires_at?: string | null;
  applied_at?: string | null;
  reverted_at?: string | null;
  approval_policy?: {
    reminder_hours?: number;
    ttl_hours?: number;
  };
};
