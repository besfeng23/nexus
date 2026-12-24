import { createHash, timingSafeEqual } from "node:crypto";
import { NextRequest, NextResponse } from "next/server";
import { getOwnerSessionFromRequest } from "@/lib/owner-auth";
import {
  fetchWorkerFleetStatus,
  recordWorkerHeartbeat,
  recoverExpiredLeases,
} from "@/lib/nexus-db";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const revalidate = 0;

const NO_STORE_HEADERS = { "Cache-Control": "no-store, max-age=0" };
const WORKER_ID_RE = /^[a-zA-Z0-9._:-]{3,80}$/;
const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function verifyBearer(req: NextRequest, expectedEnv: string | undefined): boolean {
  const expected = (expectedEnv ?? "").trim();
  if (!expected) return false;
  const authHeader = req.headers.get("authorization") ?? "";
  if (!authHeader.startsWith("Bearer ")) return false;
  const provided = authHeader.slice(7).trim();
  if (!provided) return false;

  const expectedDigest = createHash("sha256").update(expected).digest();
  const providedDigest = createHash("sha256").update(provided).digest();
  return timingSafeEqual(expectedDigest, providedDigest);
}

export async function GET(req: NextRequest) {
  const tokenOk = verifyBearer(req, process.env.NEXUS_RUNTIME_READ_TOKEN);
  const ownerAuth = tokenOk ? null : await getOwnerSessionFromRequest();

  if (!tokenOk && (!ownerAuth || !ownerAuth.ok)) {
    return NextResponse.json(
      { ok: false, error: "unauthorized" },
      { status: 401, headers: NO_STORE_HEADERS }
    );
  }

  const orgId = (req.nextUrl.searchParams.get("orgId") ?? "mbanatao").trim() || "mbanatao";

  try {
    const fleet = await fetchWorkerFleetStatus(orgId);
    return NextResponse.json({ ok: true, fleet }, { status: 200, headers: NO_STORE_HEADERS });
  } catch {
    return NextResponse.json(
      { ok: false, error: "fleet_status_unavailable" },
      { status: 500, headers: NO_STORE_HEADERS }
    );
  }
}

export async function POST(req: NextRequest) {
  if (!verifyBearer(req, process.env.NEXUS_WORKER_TOKEN)) {
    return NextResponse.json(
      { ok: false, error: "unauthorized" },
      { status: 401, headers: NO_STORE_HEADERS }
    );
  }

  let body: Record<string, unknown>;
  try {
    const parsed: unknown = await req.json();
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return NextResponse.json(
        { ok: false, error: "invalid_json_body" },
        { status: 400, headers: NO_STORE_HEADERS }
      );
    }
    body = parsed as Record<string, unknown>;
  } catch {
    return NextResponse.json(
      { ok: false, error: "invalid_json_body" },
      { status: 400, headers: NO_STORE_HEADERS }
    );
  }

  const workerId = typeof body.workerId === "string" ? body.workerId.trim() : "";
  if (!WORKER_ID_RE.test(workerId)) {
    return NextResponse.json(
      { ok: false, error: "invalid_worker_id" },
      { status: 400, headers: NO_STORE_HEADERS }
    );
  }

  const orgId =
    typeof body.orgId === "string" && body.orgId.trim() ? body.orgId.trim() : "mbanatao";
  const rawStatus = typeof body.status === "string" ? body.status.trim() : "idle";
  const status =
    rawStatus === "idle" ||
    rawStatus === "busy" ||
    rawStatus === "paused" ||
    rawStatus === "error"
      ? rawStatus
      : "idle";

  const rawWfId =
    typeof body.activeWorkflowId === "string" ? body.activeWorkflowId.trim() : "";
  const activeWorkflowId = rawWfId && UUID_RE.test(rawWfId) ? rawWfId : null;
  const lastError =
    typeof body.lastError === "string" && body.lastError.trim()
      ? body.lastError.trim().slice(0, 500)
      : null;
  const metadata =
    body.metadata && typeof body.metadata === "object" && !Array.isArray(body.metadata)
      ? (body.metadata as Record<string, unknown>)
      : {};
  const shouldRecover = body.recoverLeases === true;

  try {
    const heartbeat = await recordWorkerHeartbeat({
      workerId,
      orgId,
      status,
      activeWorkflowId,
      lastError,
      metadata,
    });

    const recoveredLeases = shouldRecover ? await recoverExpiredLeases(orgId, 25) : [];

    return NextResponse.json(
      {
        ok: true,
        heartbeat,
        recovered_leases: recoveredLeases,
      },
      { status: 200, headers: NO_STORE_HEADERS }
    );
  } catch {
    return NextResponse.json(
      { ok: false, error: "heartbeat_record_failed" },
      { status: 500, headers: NO_STORE_HEADERS }
    );
  }
}
