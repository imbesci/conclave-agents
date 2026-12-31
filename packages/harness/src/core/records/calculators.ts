export type CalculatorPromotionRecord = {
  request_id: string;
  request_kind: "publish" | "update" | "enable_discovery";
  source_calc_id: string;
  source_version: number;
  target_scope: "space" | "group" | "division" | "global";
  target_slug: string;
  title: string;
  desired_agent_discoverable: boolean;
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
  reminder_hours?: number;
  ttl_hours?: number;
  status: "pending" | "approved" | "applied" | "declined" | "expired" | "cancelled";
  applied_calc_id?: string | null;
  applied_version?: number | null;
  applied_at?: string | null;
  created_at?: string | null;
};

export type TaskCalculatorCatalogItem = {
  source: "library" | "room";
  calc_id?: string;
  scenario_id?: string;
  series_id?: string;
  slug?: string;
  scope: string;
  scope_label?: string;
  version: number;
  title: string;
  description?: string;
  when_to_use?: string;
  category?: string;
  inputs?: string[];
  outputs?: string[];
  required_for?: string[];
};

export type TaskSlidePackCatalogItem = {
  pack_id: string;
  slug: string;
  scope: "global" | "division" | "group" | "space" | string;
  scope_label?: string;
  name: string;
  description?: string;
  when_to_use?: string;
  tags?: string[];
  is_default?: boolean;
  is_effective_default?: boolean;
  layout_count?: number;
  sample_slide_count?: number;
  icon_count?: number;
  icon_categories?: string[];
  sample_icon_labels?: string[];
  has_logo_light?: boolean;
  has_logo_dark?: boolean;
  font_count?: number;
  version: number;
};

export type MissingHouseFigure = {
  figure: string;
  status: "not_run" | "example" | "mismatch";
  stated?: string;
  title?: string;
  slug?: string;
};
