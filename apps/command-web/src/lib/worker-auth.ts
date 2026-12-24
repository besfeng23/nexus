import { timingSafeEqual } from "crypto";

export type WorkerAuthResult =
  | { ok: true; workerId: string }
  | { ok: false; status: 400 | 401 | 503; error: string };

/**
 * Constant-time Bearer token check against process.env.NEXUS_WORKER_TOKEN.
 * Strictly fail-closed when NEXUS_WORKER_TOKEN is unset or empty.
 */
export function verifyWorkerBearer(request: Request): { ok: true } | { ok: false; status: 401; error: string } {
  const configured = process.env.NEXUS_WORKER_TOKEN?.trim() || "";
  if (!configured) {
    return {
      ok: false,
      status: 401,
      error: "Worker bearer auth is disabled (NEXUS_WORKER_TOKEN not configured).",
    };
  }

  const header = request.headers.get("authorization") ?? "";
  if (!header.toLowerCase().startsWith("bearer ")) {
    return {
      ok: false,
      status: 401,
      error: "Missing Bearer authorization header.",
    };
  }

  const presented = header.slice(7).trim();
  if (!presented) {
    return { ok: false, status: 401, error: "Empty Bearer token." };
  }

  const a = Buffer.from(presented, "utf8");
  const b = Buffer.from(configured, "utf8");
  if (a.length !== b.length || !timingSafeEqual(a, b)) {
    return { ok: false, status: 401, error: "Invalid worker bearer token." };
  }

  return { ok: true };
}

/**
 * Validates bounded workerId identifiers (alphanumeric, dot, dash, underscore, colon; 3-80 chars).
 */
export function validateWorkerId(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const clean = raw.trim();
  if (!/^[a-zA-Z0-9._:-]{3,80}$/.test(clean)) return null;
  return clean;
}

export function getNexusRpcConfig(): { url: string; key: string } | null {
  const url = (
    process.env.NEXUS_SUPABASE_URL?.trim() ||
    process.env.NEXT_PUBLIC_SUPABASE_URL?.trim() ||
    ""
  ).replace(/\/$/, "");
  const key = process.env.NEXUS_SUPABASE_SERVICE_ROLE_KEY?.trim() || "";
  if (!url || !key) return null;
  return { url, key };
}
