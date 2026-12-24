import { NextResponse } from "next/server";
import {
  getNexusRpcConfig,
  validateWorkerId,
  verifyWorkerBearer,
} from "@/lib/worker-auth";

export const dynamic = "force-dynamic";
export const revalidate = 0;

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
    stepIndex?: unknown;
    stepKey?: unknown;
    capabilityId?: unknown;
    state?: unknown;
    providerModelUsed?: unknown;
    costUsd?: unknown;
    inputPayload?: unknown;
    outputPayload?: unknown;
    artifactKind?: unknown;
    artifactSha256?: unknown;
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
  const stepIndex = Number(body.stepIndex);
  const stepKey = typeof body.stepKey === "string" ? body.stepKey.trim() : "";
  const capabilityId = typeof body.capabilityId === "string" ? body.capabilityId.trim() : "";
  const state = typeof body.state === "string" ? body.state.trim() : "";

  if (
    !workerId ||
    !workflowId ||
    !Number.isInteger(stepIndex) ||
    stepIndex < 0 ||
    !stepKey ||
    !capabilityId ||
    !state
  ) {
    return NextResponse.json(
      {
        ok: false,
        error:
          "Missing or invalid workflowId, workerId, stepIndex, stepKey, capabilityId, or state.",
      },
      { status: 400, headers: { "Cache-Control": "no-store, max-age=0" } }
    );
  }

  const rpcRes = await fetch(
    `${db.url}/rest/v1/rpc/record_workflow_step_event`,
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
        p_step_index: stepIndex,
        p_step_key: stepKey,
        p_capability_id: capabilityId,
        p_state: state,
        p_provider_model_used:
          typeof body.providerModelUsed === "string"
            ? body.providerModelUsed.trim()
            : null,
        p_cost_usd: Number.isFinite(Number(body.costUsd)) ? Number(body.costUsd) : 0,
        p_input_payload:
          body.inputPayload && typeof body.inputPayload === "object"
            ? body.inputPayload
            : {},
        p_output_payload:
          body.outputPayload && typeof body.outputPayload === "object"
            ? body.outputPayload
            : null,
        p_artifact_kind:
          typeof body.artifactKind === "string" ? body.artifactKind.trim() : null,
        p_artifact_sha256:
          typeof body.artifactSha256 === "string"
            ? body.artifactSha256.trim().toLowerCase()
            : null,
      }),
      cache: "no-store",
    }
  );

  if (!rpcRes.ok) {
    const errText = await rpcRes.text();
    const status =
      rpcRes.status === 403 || errText.includes("42501")
        ? 403
        : rpcRes.status === 400 || errText.includes("22023")
          ? 400
          : 502;
    return NextResponse.json(
      { ok: false, error: `Step event RPC failed (HTTP ${rpcRes.status}).` },
      { status, headers: { "Cache-Control": "no-store, max-age=0" } }
    );
  }

  const data = await rpcRes.json();
  return NextResponse.json(
    { ok: true, ...data },
    { status: 200, headers: { "Cache-Control": "no-store, max-age=0" } }
  );
}
