export type ApprovalStage = {
  stage: number;
  kind: string;
  id?: string;
  label?: string;
  status: string;
  decided_by?: string | null;
  decided_at?: string | null;
};
