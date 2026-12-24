import type { WorkflowState } from "../../packages/contracts/src/index.js";

/**
 * Stateless Fly.io worker for the 12-state PostgreSQL SKIP LOCKED workflow engine.
 * Zero AWS dependencies. Region: sin (Singapore) or nrt (Tokyo).
 */
export const CLAIM_NEXT_WORKFLOW_SQL = `
  WITH next_wf AS (
    SELECT id
      FROM nexus.workflows
     WHERE state IN ('Authorized', 'Running', 'Verifying')
       AND (lease_expires_at IS NULL OR lease_expires_at < now())
     ORDER BY created_at ASC
     FOR UPDATE SKIP LOCKED
     LIMIT 1
  )
  UPDATE nexus.workflows w
     SET state = CASE WHEN w.state = 'Authorized' THEN 'Running' ELSE w.state END,
         lease_owner = $1,
         lease_expires_at = now() + interval '60 seconds',
         attempt_count = w.attempt_count + 1
    FROM next_wf
   WHERE w.id = next_wf.id
  RETURNING w.*;
`;

export const ALLOWED_TRANSITIONS: Record<WorkflowState, WorkflowState[]> = {
  Draft: ["Planning", "Cancelled"],
  Planning: ["AwaitingApproval", "Blocked", "Failed", "Cancelled"],
  AwaitingApproval: ["Authorized", "Blocked", "Cancelled", "Escalated"],
  Authorized: ["Running", "Paused", "Cancelled"],
  Running: ["Verifying", "Paused", "Blocked", "Failed", "Escalated"],
  Paused: ["Running", "Cancelled"],
  Blocked: ["Planning", "AwaitingApproval", "Escalated", "Cancelled"],
  Failed: ["Planning", "Escalated", "Cancelled"],
  Cancelled: [],
  Verifying: ["Completed", "Failed", "Escalated"],
  Completed: [],
  Escalated: ["AwaitingApproval", "Cancelled"],
};

export function canTransition(from: WorkflowState, to: WorkflowState): boolean {
  return ALLOWED_TRANSITIONS[from].includes(to);
}
