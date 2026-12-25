import { timingSafeEqual } from "crypto";
import { NextResponse } from "next/server";
import {
  compileGlobalInstructionsHeader,
  verifyConstitutionIntegrity,
} from "@/lib/constitution.mjs";
import { getOwnerSessionFromRequest } from "@/lib/owner-auth";

export const dynamic = "force-dynamic";
export const revalidate = 0;

interface ActiveConstitutionRow {
  id: string;
  org_id: string;
  version: string;
  status: string;
  content_yaml: string;
  compiled_json: Record<string, unknown>;
  content_sha256: string;
  activated_by: string | null;
  activated_at: string | null;
}

/**
 * Constant-time comparison against NEXUS_RUNTIME_READ_TOKEN.
 * If the env var is unset or empty, bearer machine auth is strictly disabled (never falls open).
 */
function verifyRuntimeBearer(request: Request): boolean {
  const configured = process.env.NEXUS_RUNTIME_READ_TOKEN?.trim() || "";
  if (!configured) return false;

  const header = request.headers.get("authorization") ?? "";
  if (!header.toLowerCase().startsWith("bearer ")) return false;
  const presented = header.slice(7).trim();
  if (!presented) return false;

  const a = Buffer.from(presented, "utf8");
  const b = Buffer.from(configured, "utf8");
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

export async function GET(request: Request) {
  const runtimeAuthorized = verifyRuntimeBearer(request);
  if (!runtimeAuthorized) {
    const ownerAuth = await getOwnerSessionFromRequest();
    if (!ownerAuth.ok) {
      return NextResponse.json(
        {
          ok: false,
          error:
            "Unauthorized: provide a valid owner session cookie or NEXUS_RUNTIME_READ_TOKEN bearer header.",
        },
        {
          status: 401,
          headers: { "Cache-Control": "no-store, max-age=0" },
        }
      );
    }
  }

  const url = (
    process.env.NEXUS_SUPABASE_URL?.trim() ||
    process.env.NEXT_PUBLIC_SUPABASE_URL?.trim() ||
    ""
  ).replace(/\/$/, "");
  const key = process.env.NEXUS_SUPABASE_SERVICE_ROLE_KEY?.trim() || "";

  if (!url || !key) {
    return NextResponse.json(
      { ok: false, error: "Nexus database environment variables are not set." },
      { status: 503, headers: { "Cache-Control": "no-store, max-age=0" } }
    );
  }

  const res = await fetch(
    `${url}/rest/v1/constitution_versions?select=id,org_id,version,status,content_yaml,compiled_json,content_sha256,activated_by,activated_at&status=eq.active&order=activated_at.desc&limit=1`,
    {
      method: "GET",
      headers: {
        apikey: key,
        Authorization: `Bearer ${key}`,
        "Accept-Profile": "nexus",
        Accept: "application/json",
      },
      cache: "no-store",
    }
  );

  if (!res.ok) {
    return NextResponse.json(
      { ok: false, error: `Nexus database read failed (HTTP ${res.status}).` },
      { status: 502, headers: { "Cache-Control": "no-store, max-age=0" } }
    );
  }

  const rows = (await res.json()) as ActiveConstitutionRow[];
  const active = rows[0];
  if (!active) {
    return NextResponse.json(
      { ok: false, error: "No active constitution version found." },
      { status: 404, headers: { "Cache-Control": "no-store, max-age=0" } }
    );
  }

  // Shared with worker-tick: SHA-256 of CRLF-normalized, trimmed content_yaml (unchanged semantics).
  const { integrityVerified, computedSha256 } = verifyConstitutionIntegrity(active);

  return NextResponse.json(
    {
      ok: true,
      auth_mode: runtimeAuthorized ? "runtime_bearer" : "owner_session",
      id: active.id,
      org_id: active.org_id,
      version: active.version,
      content_yaml: active.content_yaml,
      compiled_json: active.compiled_json,
      content_sha256: active.content_sha256,
      computed_sha256: computedSha256,
      integrity_verified: integrityVerified,
      activated_by: active.activated_by,
      activated_at: active.activated_at,
      global_instructions_header: compileGlobalInstructionsHeader(
        active,
        integrityVerified
      ),
    },
    { status: 200, headers: { "Cache-Control": "no-store, max-age=0" } }
  );
}
