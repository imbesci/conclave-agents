export type WidgetReadResult = {
  key: string;
  rows?: unknown[];
  label_ids?: number[];
  error?: string;
  denied?: boolean;
};
