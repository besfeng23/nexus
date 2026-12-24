import { NextResponse } from "next/server";
import { getOwnerSessionFromRequest, isSameOrigin } from "@/lib/owner-auth";
import { retryDeadLetterWorkflow } from "@/lib/nexus-db";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const revalidate = 0;

const NO_STORE = { "Cache-Control": "no-store, max-age=0" };
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function POST(
  request: Request,
  context: { params: Promise<{ id: string }> }
): Promise<NextResponse> {
  // Reject cross-origin requests immediately when Origin header is present.
  if (request.headers.get("origin") && !isSameOrigin(request)) {
    return NextResponse.json(
      { ok: false, error: "invalid_origin" },
      { status: 403, headers: NO_STORE }
    );
  }

  // Fail-closed owner session verification (401 unauth, 403 not_owner).
  const auth = await getOwnerSessionFromRequest();
  if (!auth.ok) {
    return NextResponse.json(
      { ok: false, error: auth.reason, message: auth.message },
      { status: auth.status, headers: NO_STORE }
    );
  }

  // Enforce same-origin on cookie-authenticated mutations.
  const hasBearer = (request.headers.get("authorization") ?? "")
    .toLowerCase()
    .startsWith("bearer ");
  if (!hasBearer && !isSameOrigin(request)) {
    return NextResponse.json(
      { ok: false, error: "invalid_origin" },
      { status: 403, headers: NO_STORE }
    );
  }

  // Strict AAL2 MFA gate (never bare OTP).
  if (!auth.session.mfaVerified) {
    return NextResponse.json(
      {
        ok: false,
        error: "mfa_required",
        message: "Verified AAL2 MFA (TOTP/WebAuthn) is required to retry a dead-lettered workflow.",
      },
      { status: 403, headers: NO_STORE }
    );
  }

  const { id } = await context.params;
  const workflowId = (id ?? "").trim();
  if (!UUID_RE.test(workflowId)) {
    return NextResponse.json(
      { ok: false, error: "invalid_workflow_id" },
      { status: 400, headers: NO_STORE }
    );
  }

  let reason: string | null = null;
  try {
    const contentType = request.headers.get("content-type") ?? "";
    if (contentType.includes("application/json")) {
      const body = (await request.json()) as { reason?: unknown };
      if (typeof body?.reason === "string") {
        const trimmed = body.reason.trim().slice(0, 300);
        reason = trimmed || null;
      }
    }
  } catch {
    return NextResponse.json(
      { ok: false, error: "invalid_json_body" },
      { status: 400, headers: NO_STORE }
    );
  }

  try {
    const workflow = await retryDeadLetterWorkflow({
      workflowId,
      actorUserId: auth.session.userId,
      mfaVerified: true,
      reason,
    });
    return NextResponse.json(
      { ok: true, workflow },
      { status: 200, headers: NO_STORE }
    );
  } catch (err) {
    const msg = err instanceof Error ? err.message : "retry_failed";
    if (msg.includes("MFA_REQUIRED") || msg.includes("OWNER_REQUIRED")) {
      return NextResponse.json(
        { ok: false, error: "mfa_required" },
        { status: 403, headers: NO_STORE }
      );
    }
    if (msg.includes("WORKFLOW_NOT_FOUND")) {
      return NextResponse.json(
        { ok: false, error: "workflow_not_found" },
        { status: 404, headers: NO_STORE }
      );
    }
    if (msg.includes("WORKFLOW_NOT_RETRYABLE") || msg.includes("MISSING_PLAN_HASH")) {
      return NextResponse.json(
        { ok: false, error: "workflow_not_retryable" },
        { status: 409, headers: NO_STORE }
      );
    }
    if (msg.includes("SPEND_PAUSED")) {
      return NextResponse.json(
        { ok: false, error: "spend_paused" },
        { status: 409, headers: NO_STORE }
      );
    }
    return NextResponse.json(
      { ok: false, error: "retry_failed" },
      { status: 500, headers: NO_STORE }
    );
  }
}
