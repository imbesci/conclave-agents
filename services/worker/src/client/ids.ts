export const TASK_QUEUE = process.env.CONCLAVE_TASK_QUEUE ?? "conclave-agents";
export const SCHEDULE_PREFIX = "conclave-playbook:";
export const workflowIdFor = (rootTaskId: string) => `conclave-task-${rootTaskId}`;
export const sessionTitleWorkflowIdFor = (rootTaskId: string) => `conclave-title-${rootTaskId}`;
export const memoryExtractWorkflowIdFor = (rootTaskId: string, suffix = "turn") =>
  `conclave-mem-extract-${rootTaskId}-${suffix}`;
export const featureWorkflowIdFor = (requestId: string) => `conclave-feature-req-${requestId}`;
export const calculatorPromotionWorkflowIdFor = (requestId: string) => `conclave-calc-promo-${requestId}`;
export const memoryChangeWorkflowIdFor = (requestId: string) => `conclave-mem-change-${requestId}`;
export const jobWorkflowIdFor = (kind: string, id: string) => `conclave-job-${kind}-${id}`;

export const scheduleIdFor = (divisionId: string | null | undefined, slug: string) =>
  divisionId ? `conclave-playbook:div:${divisionId}:${slug}` : `conclave-playbook:global:${slug}`;
