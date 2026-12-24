import { NextRequest, NextResponse } from "next/server";
import { getOwnerSessionFromRequest } from "@/lib/owner-auth";
import { getNexusRpcConfig, verifyWorkerBearer } from "@/lib/worker-auth";
import { sanitizeOutboxItems } from "@/lib/memory-outbox.mjs";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const revalidate = 0;

const NO_STORE = { "Cache-Control": "no-store, max-age=0" };

async function callOutboxRpc(name: string, payload: Record<string, unknown>): Promise<unknown> {
  const db = getNexusRpcConfig();
  if (!db) throw new Error("db_unconfigured");
  const res = await fetch(`${db.url}/rest/v1/rpc/${name}`, {
    method: "POST",
    headers: {
      apikey: db.key,
      Authorization: `Bearer ${db.key}`,
      "Content-Profile": "nexus",
      "Accept-Profile": "nexus",
      "Content-Type": "application/json",
    },
    body: JSON.stringify(payload),
    cache: "no-store",
  });
  if (!res.ok) throw new Error(`rpc_${name}_http_${res.status}`);
  return res.json();
}

function memoryCmsConfigured(): boolean {
  const url = process.env.NEXUS_MEMORY_CMS_URL?.trim() ?? "";
  const token =
    process.env.NEXUS_MEMORY_CMS_TOKEN?.trim() ||
    process.env.NEXUS_MEMORY_CMS_SCOPED_TOKEN?.trim() ||
    "";
  return Boolean(url) && Boolean(token);
}

// GET: owner-auth (same guard as /api/audit/export and /api/overview) readback of pending outbox.
export async function GET(req: NextRequest): Promise<NextResponse> {
  const auth = await getOwnerSessionFromRequest();
  if (!auth.ok) {
    return NextResponse.json(
      { ok: false, error: auth.reason, message: auth.message },
      { status: auth.status, headers: NO_STORE }
    );
  }

  const rawLimit = req.nextUrl.searchParams.get("limit");
  let limit = 50;
  if (rawLimit !== null && rawLimit.trim() !== "") {
    if (!/^\d{1,3}$/.test(rawLimit.trim())) {
      return NextResponse.json({ ok: false, error: "invalid_limit" }, { status: 400, headers: NO_STORE });
    }
    limit = Math.min(Math.max(Number.parseInt(rawLimit.trim(), 10), 1), 100);
  }

  try {
    const data = (await callOutboxRpc("list_pending_memory_outbox", { p_limit: limit })) as {
      pending_count?: number;
      items?: unknown[];
    } | null;
    const items = sanitizeOutboxItems(data?.items ?? []);
    return NextResponse.json(
      {
        ok: true,
        pending_count: Number(data?.pending_count ?? items.length),
        limit,
        items,
        drain_mode: memoryCmsConfigured() ? "configured_not_enabled" : "deferred_unconfigured",
      },
      { status: 200, headers: NO_STORE }
    );
  } catch {
    return NextResponse.json(
      { ok: false, error: "memory_outbox_unavailable" },
      { status: 503, headers: NO_STORE }
    );
  }
}

// POST: drain hook. Owner session or constant-time NEXUS_WORKER_TOKEN bearer.
// Never uses a Tokyo Memory service_role key and never reports a fake successful drain.
export async function POST(request: Request): Promise<NextResponse> {
  const hasBearer = (request.headers.get("authorization") ?? "").toLowerCase().startsWith("bearer ");
  const workerAuth = hasBearer ? verifyWorkerBearer(request) : null;
  let authorized = workerAuth?.ok === true;
  if (!authorized) {
    const owner = await getOwnerSessionFromRequest();
    authorized = owner.ok === true;
  }
  if (!authorized) {
    return NextResponse.json({ ok: false, error: "unauthorized" }, { status: 401, headers: NO_STORE });
  }

  if (!memoryCmsConfigured()) {
    return NextResponse.json(
      { ok: true, drained: 0, mode: "deferred_unconfigured" },
      { status: 200, headers: NO_STORE }
    );
  }

  // CMS configured but delivery is intentionally not enabled in this slice: report deferred, drain nothing.
  return NextResponse.json(
    { ok: true, drained: 0, mode: "deferred_not_enabled" },
    { status: 200, headers: NO_STORE }
  );
}
