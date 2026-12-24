import { NextResponse } from "next/server";
import {
  getNexusRpcConfig,
  validateWorkerId,
  verifyWorkerBearer,
} from "@/lib/worker-auth";

export const dynamic = "force-dynamic";
export const revalidate = 0;

const ALLOWED_TARGETS = new Set([
  "Verifying",
  "Completed",
  "Failed",
  "Blocked",
  "Escalated",
]);

export async function POST(request: Request) {
  const auth = verifyWorkerBearer(request);
  if (!auth.ok) {
    return NextResponse.json(
      { ok: false, error: auth.error },
      { status: auth.status, headers: { "Cache-Control": "no-store, max-age=0" } }
    );
  }

  const db = getNexusRpcConfig();
  if (!db) {
    return NextResponse.json(
      { ok: false, error: "Nexus database environment variables are not set." },
      { status: 503, headers: { "Cache-Control": "no-store, max-age=0" } }
    );
  }

  let body: {
    workflowId?: unknown;
    workerId?: unknown;
    targetState?: unknown;
    errorCode?: unknown;
    errorMessage?: unknown;
  };
  try {
    body = (await request.json()) as typeof body;
  } catch {
    return NextResponse.json(
      { ok: false, error: "Invalid JSON body." },
      { status: 400, headers: { "Cache-Control": "no-store, max-age=0" } }
    );
  }

  const workerId = validateWorkerId(body.workerId);
  const workflowId = typeof body.workflowId === "string" ? body.workflowId.trim() : "";
  const targetState = typeof body.targetState === "string" ? body.targetState.trim() : "";

  if (!workerId || !workflowId || !ALLOWED_TARGETS.has(targetState)) {
    return NextResponse.json(
      {
        ok: false,
        error:
          "Missing or invalid workflowId, workerId, or targetState (Verifying/Completed/Failed/Blocked/Escalated).",
      },
      { status: 400, headers: { "Cache-Control": "no-store, max-age=0" } }
    );
  }

  const rpcRes = await fetch(
    `${db.url}/rest/v1/rpc/complete_or_fail_workflow`,
    {
      method: "POST",
      headers: {
        apikey: db.key,
        Authorization: `Bearer ${db.key}`,
        "Content-Profile": "nexus",
        "Accept-Profile": "nexus",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        p_workflow_id: workflowId,
        p_worker_id: workerId,
        p_target_state: targetState,
        p_error_code:
          typeof body.errorCode === "string" ? body.errorCode.trim() : null,
        p_error_message:
          typeof body.errorMessage === "string" ? body.errorMessage.trim() : null,
      }),
      cache: "no-store",
    }
  );

  if (!rpcRes.ok) {
    const errText = await rpcRes.text();
    const status = rpcRes.status === 403 || errText.includes("42501") ? 403 : 502;
    return NextResponse.json(
      { ok: false, error: `Complete RPC failed (HTTP ${rpcRes.status}).` },
      { status, headers: { "Cache-Control": "no-store, max-age=0" } }
    );
  }

  const data = await rpcRes.json();
  return NextResponse.json(
    { ok: true, ...data },
    { status: 200, headers: { "Cache-Control": "no-store, max-age=0" } }
  );
}
