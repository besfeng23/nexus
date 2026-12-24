import { CLAIM_NEXT_WORKFLOW_SQL } from "./engine.js";

export interface DbClient {
  query<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<{ rows: T[] }>;
}

export interface WorkflowRow {
  id: string;
  org_id: string;
  project_id: string;
  state: string;
  attempt_count: number;
  max_attempts: number;
}

const LEASE_RENEW_SQL = `
  UPDATE nexus.workflows
     SET lease_expires_at = now() + interval '60 seconds'
   WHERE id = $1
     AND lease_owner = $2;
`;

const POLL_INTERVAL_MS = 2_000;
const HEARTBEAT_INTERVAL_MS = 20_000;

/**
 * Stateless durable worker loop for Fly.io (Singapore `sin` region).
 * Uses PostgreSQL FOR UPDATE SKIP LOCKED + lease heartbeats for crash recovery.
 */
export async function runWorkerLoop(
  db: DbClient,
  workerId: string,
  handler: (wf: WorkflowRow) => Promise<void>,
  signal: AbortSignal
): Promise<void> {
  while (!signal.aborted) {
    const claimed = await db.query<WorkflowRow>(CLAIM_NEXT_WORKFLOW_SQL, [workerId]);
    const wf = claimed.rows[0];

    if (!wf) {
      await delay(POLL_INTERVAL_MS, signal);
      continue;
    }

    const heartbeat = setInterval(() => {
      db.query(LEASE_RENEW_SQL, [wf.id, workerId]).catch(() => {
        // Lease renewal failures are logged by telemetry and recovered when lease expires.
      });
    }, HEARTBEAT_INTERVAL_MS);

    try {
      await handler(wf);
    } catch (err) {
      const nextState = wf.attempt_count >= wf.max_attempts ? "Escalated" : "Failed";
      const message = err instanceof Error ? err.message.slice(0, 500) : "unknown_worker_error";
      await db.query(
        `UPDATE nexus.workflows
            SET state = $2,
                lease_owner = NULL,
                lease_expires_at = NULL,
                last_error_message = $3
          WHERE id = $1`,
        [wf.id, nextState, message]
      );
    } finally {
      clearInterval(heartbeat);
    }
  }
}

function delay(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const t = setTimeout(resolve, ms);
    signal.addEventListener(
      "abort",
      () => {
        clearTimeout(t);
        resolve();
      },
      { once: true }
    );
  });
}
