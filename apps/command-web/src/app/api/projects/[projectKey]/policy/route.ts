import { NextResponse } from "next/server";
import { getOwnerSessionFromRequest, isSameOrigin } from "@/lib/owner-auth";
import { validateProjectFilterKey } from "@/lib/project-filter.mjs";
import {
  fetchProjectRuntimePolicies,
  upsertProjectRuntimePolicy,
} from "@/lib/nexus-db";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const revalidate = 0;

const NO_STORE = { "Cache-Control": "no-store, max-age=0" };
const ALLOWED_PROVIDERS = new Set(["google_gemini", "openai", "anthropic"]);

function validateConcreteProjectKey(raw: string): { ok: true; projectKey: string } | { ok: false; error: string } {
  const trimmed = (raw ?? "").trim();
  if (!trimmed || trimmed === "all") {
    return { ok: false, error: "invalid_project_key" };
  }
  const check = validateProjectFilterKey(trimmed);
  if (!check.ok || !check.projectKey) {
    return { ok: false, error: check.ok ? "invalid_project_key" : check.error };
  }
  return { ok: true, projectKey: check.projectKey };
}

export async function GET(
  _request: Request,
  context: { params: Promise<{ projectKey: string }> }
): Promise<NextResponse> {
  const auth = await getOwnerSessionFromRequest();
  if (!auth.ok) {
    return NextResponse.json(
      { ok: false, error: auth.reason, message: auth.message },
      { status: auth.status, headers: NO_STORE }
    );
  }

  const { projectKey: rawKey } = await context.params;
  const keyCheck = validateConcreteProjectKey(rawKey);
  if (!keyCheck.ok) {
    return NextResponse.json(
      { ok: false, error: keyCheck.error },
      { status: 400, headers: NO_STORE }
    );
  }

  try {
    const policies = await fetchProjectRuntimePolicies(keyCheck.projectKey);
    const policy = policies.find((p) => p.project_key === keyCheck.projectKey) ?? null;
    if (!policy) {
      return NextResponse.json(
        { ok: false, error: "policy_not_found" },
        { status: 404, headers: NO_STORE }
      );
    }
    return NextResponse.json(
      { ok: true, policy },
      { status: 200, headers: NO_STORE }
    );
  } catch {
    return NextResponse.json(
      { ok: false, error: "policy_fetch_failed" },
      { status: 500, headers: NO_STORE }
    );
  }
}

async function handleUpsert(
  request: Request,
  context: { params: Promise<{ projectKey: string }> }
): Promise<NextResponse> {
  if (request.headers.get("origin") && !isSameOrigin(request)) {
    return NextResponse.json(
      { ok: false, error: "invalid_origin" },
      { status: 403, headers: NO_STORE }
    );
  }

  const auth = await getOwnerSessionFromRequest();
  if (!auth.ok) {
    return NextResponse.json(
      { ok: false, error: auth.reason, message: auth.message },
      { status: auth.status, headers: NO_STORE }
    );
  }

  const hasBearer = (request.headers.get("authorization") ?? "")
    .toLowerCase()
    .startsWith("bearer ");
  if (!hasBearer && !isSameOrigin(request)) {
    return NextResponse.json(
      { ok: false, error: "invalid_origin" },
      { status: 403, headers: NO_STORE }
    );
  }

  if (!auth.session.mfaVerified) {
    return NextResponse.json(
      {
        ok: false,
        error: "mfa_required",
        message: "Verified AAL2 MFA (TOTP/WebAuthn) is required to update project runtime policy.",
      },
      { status: 403, headers: NO_STORE }
    );
  }

  const { projectKey: rawKey } = await context.params;
  const keyCheck = validateConcreteProjectKey(rawKey);
  if (!keyCheck.ok) {
    return NextResponse.json(
      { ok: false, error: keyCheck.error },
      { status: 400, headers: NO_STORE }
    );
  }

  let body: Record<string, unknown>;
  try {
    body = (await request.json()) as Record<string, unknown>;
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return NextResponse.json(
        { ok: false, error: "invalid_json_body" },
        { status: 400, headers: NO_STORE }
      );
    }
  } catch {
    return NextResponse.json(
      { ok: false, error: "invalid_json_body" },
      { status: 400, headers: NO_STORE }
    );
  }

  const dailyCap = Number(body.daily_spend_cap_usd);
  const perCallCap = Number(body.per_call_cap_usd);
  if (!Number.isFinite(dailyCap) || dailyCap < 0 || dailyCap > 100) {
    return NextResponse.json(
      { ok: false, error: "invalid_daily_spend_cap_usd" },
      { status: 400, headers: NO_STORE }
    );
  }
  if (!Number.isFinite(perCallCap) || perCallCap < 0 || perCallCap > 25) {
    return NextResponse.json(
      { ok: false, error: "invalid_per_call_cap_usd" },
      { status: 400, headers: NO_STORE }
    );
  }

  if (!Array.isArray(body.allowed_providers) || body.allowed_providers.length === 0) {
    return NextResponse.json(
      { ok: false, error: "invalid_allowed_providers" },
      { status: 400, headers: NO_STORE }
    );
  }
  const providers: string[] = [];
  for (const raw of body.allowed_providers) {
    const p = typeof raw === "string" ? raw.trim() : "";
    if (!ALLOWED_PROVIDERS.has(p)) {
      return NextResponse.json(
        { ok: false, error: "disallowed_provider" },
        { status: 400, headers: NO_STORE }
      );
    }
    if (!providers.includes(p)) providers.push(p);
  }

  const zdrRequired = Boolean(body.zdr_required);
  const paused = Boolean(body.paused);
  const pauseReason =
    typeof body.pause_reason === "string" && body.pause_reason.trim()
      ? body.pause_reason.trim().slice(0, 300)
      : null;

  try {
    const policy = await upsertProjectRuntimePolicy({
      projectKey: keyCheck.projectKey,
      dailySpendCapUsd: dailyCap,
      perCallCapUsd: perCallCap,
      allowedProviders: providers,
      zdrRequired,
      paused,
      pauseReason,
      actorUserId: auth.session.userId,
      mfaVerified: true,
    });
    return NextResponse.json(
      { ok: true, policy },
      { status: 200, headers: NO_STORE }
    );
  } catch (err) {
    const msg = err instanceof Error ? err.message : "policy_update_failed";
    if (msg.includes("MFA_REQUIRED") || msg.includes("OWNER_REQUIRED")) {
      return NextResponse.json(
        { ok: false, error: "mfa_required" },
        { status: 403, headers: NO_STORE }
      );
    }
    if (msg.includes("INVALID_") || msg.includes("UNKNOWN_") || msg.includes("DISALLOWED_")) {
      return NextResponse.json(
        { ok: false, error: "invalid_policy_parameters" },
        { status: 400, headers: NO_STORE }
      );
    }
    return NextResponse.json(
      { ok: false, error: "policy_update_failed" },
      { status: 500, headers: NO_STORE }
    );
  }
}

export async function PUT(
  request: Request,
  context: { params: Promise<{ projectKey: string }> }
): Promise<NextResponse> {
  return handleUpsert(request, context);
}

export async function POST(
  request: Request,
  context: { params: Promise<{ projectKey: string }> }
): Promise<NextResponse> {
  return handleUpsert(request, context);
}
