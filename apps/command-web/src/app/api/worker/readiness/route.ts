// Replacement for apps/command-web/src/app/api/worker/readiness/route.ts

import { createHash, timingSafeEqual } from "crypto";
import { NextRequest, NextResponse } from "next/server";
import { getOwnerSessionFromRequest } from "@/lib/owner-auth";
import {
  fetchControlPlaneHealth,
  getWorkerReadinessFlags,
  type ControlPlaneHealth,
} from "@/lib/nexus-db";

export const dynamic = "force-dynamic";
export const revalidate = 0;
export const runtime = "nodejs";

const WORKER_ENDPOINTS = {
  claim: "/api/worker/claim",
  events: "/api/worker/events",
  complete: "/api/worker/complete",
  readiness: "/api/worker/readiness",
} as const;

function isValidRuntimeReadToken(req: NextRequest): boolean {
  const expected = process.env.NEXUS_RUNTIME_READ_TOKEN?.trim() ?? "";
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
  const tokenAuthorized = isValidRuntimeReadToken(req);
  const ownerAuth = tokenAuthorized ? null : await getOwnerSessionFromRequest();

  if (!tokenAuthorized && (!ownerAuth || !ownerAuth.ok)) {
    return NextResponse.json(
      { ok: false, error: "unauthorized" },
      {
        status: 401,
        headers: { "Cache-Control": "no-store, max-age=0" },
      }
    );
  }

  const flags = getWorkerReadinessFlags();

  let dbHealth: ControlPlaneHealth | { db_ok: false; error: "db_check_failed" };
  try {
    dbHealth = await fetchControlPlaneHealth();
  } catch {
    dbHealth = { db_ok: false, error: "db_check_failed" };
  }

  return NextResponse.json(
    {
      ok: true,
      ...flags,
      db_health: dbHealth,
      endpoints: WORKER_ENDPOINTS,
      vercel_protection_bypass_note:
        "When Vercel Authentication SSO is enabled (deploymentType: all), external workers must also send the Vercel Protection Bypass header/cookie in addition to bearer auth.",
    },
    {
      status: 200,
      headers: { "Cache-Control": "no-store, max-age=0" },
    }
  );
}
