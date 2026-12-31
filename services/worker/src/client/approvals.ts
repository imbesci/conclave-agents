import type { SupervisedWork } from "@conclave/harness";
import {
  type Client,
  WorkflowIdReusePolicy,
  WorkflowExecutionAlreadyStartedError,
  WorkflowNotFoundError,
} from "@temporalio/client";
import { memoryChangeApproval, memoryChangeDecisionSignal } from "../workflows/memory-change.ts";
import {
  calculatorPromotionApproval,
  calculatorPromotionDecisionSignal,
} from "../workflows/calculator-promotion.ts";
import { featureChangeApproval, featureDecisionSignal } from "../workflows/feature-approval.ts";
import { superviseJob } from "../workflows/jobs.ts";
import {
  featureWorkflowIdFor,
  calculatorPromotionWorkflowIdFor,
  memoryChangeWorkflowIdFor,
  TASK_QUEUE,
  jobWorkflowIdFor,
} from "./ids.ts";

const APPROVALS = {
  feature: {
    workflow: featureChangeApproval,
    workflowId: featureWorkflowIdFor,
    decided: featureDecisionSignal,
  },
  calculator: {
    workflow: calculatorPromotionApproval,
    workflowId: calculatorPromotionWorkflowIdFor,
    decided: calculatorPromotionDecisionSignal,
  },
  memory_change: {
    workflow: memoryChangeApproval,
    workflowId: memoryChangeWorkflowIdFor,
    decided: memoryChangeDecisionSignal,
  },
};
const isApproval = (kind: string): kind is keyof typeof APPROVALS => Object.hasOwn(APPROVALS, kind);

export async function ensureSupervised(
  client: Client,
  work: SupervisedWork,
  opts: { moved: boolean },
): Promise<void> {
  const common = { taskQueue: TASK_QUEUE, workflowIdReusePolicy: WorkflowIdReusePolicy.ALLOW_DUPLICATE };
  try {
    if (!isApproval(work.kind)) {
      const { kind, id } = work;
      await client.workflow.start(superviseJob, {
        ...common,
        workflowId: jobWorkflowIdFor(kind, id),
        args: [{ kind, id }],
      });
      return;
    }
    const { workflow, workflowId, decided } = APPROVALS[work.kind];
    const start = {
      ...common,
      workflowId: workflowId(work.id),
      args: [{ requestId: work.id }] as [{ requestId: string }],
    };
    if (opts.moved)
      await client.workflow.signalWithStart(workflow, { ...start, signal: decided, signalArgs: [{}] });
    else await client.workflow.start(workflow, start);
  } catch (err) {
    if (!(err instanceof WorkflowExecutionAlreadyStartedError)) throw err;
  }
}

export async function workClosed(client: Client, work: Pick<SupervisedWork, "kind" | "id">): Promise<void> {
  if (!isApproval(work.kind)) return;
  const { workflowId, decided } = APPROVALS[work.kind];
  try {
    await client.workflow.getHandle(workflowId(work.id)).signal(decided, {});
  } catch (err) {
    if (!(err instanceof WorkflowNotFoundError)) throw err;
  }
}
