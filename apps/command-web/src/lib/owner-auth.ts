import { cookies, headers } from "next/headers";

export const NEXUS_SESSION_COOKIE = "nexus_access_token";

export interface VerifiedOwnerSession {
  userId: string;
  email: string;
  aal: string | null;
  mfaVerified: boolean;
  mfaAmr: string[];
  hasVerifiedTotp: boolean;
  totpFactorId: string | null;
  accessToken: string;
}

export type OwnerAuthResult =
  | { ok: true; session: VerifiedOwnerSession }
  | {
      ok: false;
      status: 401 | 403 | 503;
      reason: "unconfigured" | "missing_token" | "invalid_token" | "not_owner";
      message: string;
    };

function getAuthConfig() {
  const authUrl = (
    process.env.NEXUS_AUTH_SUPABASE_URL?.trim() || ""
  ).replace(/\/$/, "");
  const authAnonKey = process.env.NEXUS_AUTH_SUPABASE_ANON_KEY?.trim() || "";
  const allowedUserIds = (process.env.NEXUS_OWNER_USER_IDS ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  const allowedEmails = (process.env.NEXUS_OWNER_EMAILS ?? "")
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  return { authUrl, authAnonKey, allowedUserIds, allowedEmails };
}

function decodeJwtPayload(token: string): Record<string, unknown> | null {
  try {
    const parts = token.split(".");
    if (parts.length !== 3) return null;
    const base64 = parts[1].replace(/-/g, "+").replace(/_/g, "/");
    const padded = base64.padEnd(Math.ceil(base64.length / 4) * 4, "=");
    const decoded = Buffer.from(padded, "base64").toString("utf8");
    return JSON.parse(decoded) as Record<string, unknown>;
  } catch {
    return null;
  }
}

export function isSameOrigin(request: Request): boolean {
  const origin = request.headers.get("origin");
  if (!origin) return false;
  let originHost: string;
  try {
    originHost = new URL(origin).host.toLowerCase();
  } catch {
    return false;
  }
  const forwardedHost = request.headers
    .get("x-forwarded-host")
    ?.split(",")[0]
    ?.trim();
  const hostHeader = request.headers.get("host")?.trim();
  const expectedHost = (forwardedHost || hostHeader || "").toLowerCase();
  return Boolean(expectedHost) && originHost === expectedHost;
}

export function isHttpsRequest(request: Request): boolean {
  const proto = request.headers.get("x-forwarded-proto")?.split(",")[0]?.trim();
  if (proto) return proto.toLowerCase() === "https";
  if (request.url.toLowerCase().startsWith("https://")) return true;
  return process.env.NODE_ENV === "production";
}

interface SupabaseAuthFactor {
  id?: string;
  factor_type?: string;
  status?: string;
}

/**
 * Fail-closed owner verification against Tokyo Auth DB (Supabase Auth).
 * - Validates token live via GET /auth/v1/user (never trusts raw JWT alone).
 * - Requires email_confirmed_at when authorizing strictly via NEXUS_OWNER_EMAILS.
 * - Counts MFA as verified ONLY for aal === "aal2" or strict second-factor AMR
 *   methods ("totp", "webauthn", "mfa/totp") — never bare "otp".
 * - Extracts verified TOTP factor ID (if enrolled) for inline AAL2 step-up.
 */
export async function verifyOwnerToken(
  token: string | null | undefined
): Promise<OwnerAuthResult> {
  const { authUrl, authAnonKey, allowedUserIds, allowedEmails } = getAuthConfig();

  if (
    !authUrl ||
    !authAnonKey ||
    (allowedUserIds.length === 0 && allowedEmails.length === 0)
  ) {
    return {
      ok: false,
      status: 503,
      reason: "unconfigured",
      message:
        "Owner auth is not configured (missing NEXUS_AUTH_SUPABASE_URL, NEXUS_AUTH_SUPABASE_ANON_KEY, or NEXUS_OWNER_USER_IDS / NEXUS_OWNER_EMAILS).",
    };
  }

  const cleanToken = token?.trim() || "";
  if (!cleanToken) {
    return {
      ok: false,
      status: 401,
      reason: "missing_token",
      message: "Owner sign-in required.",
    };
  }

  let userRes: Response;
  try {
    userRes = await fetch(`${authUrl}/auth/v1/user`, {
      method: "GET",
      headers: {
        apikey: authAnonKey,
        Authorization: `Bearer ${cleanToken}`,
      },
      cache: "no-store",
    });
  } catch {
    return {
      ok: false,
      status: 503,
      reason: "invalid_token",
      message: "Unable to verify session with Auth provider (fail-closed).",
    };
  }

  if (!userRes.ok) {
    return {
      ok: false,
      status: 401,
      reason: "invalid_token",
      message: "Session expired or invalid. Please sign in again.",
    };
  }

  const user = (await userRes.json()) as {
    id?: string;
    email?: string;
    email_confirmed_at?: string | null;
    factors?: SupabaseAuthFactor[];
  };
  const userId = user.id?.trim() || "";
  const email = user.email?.trim().toLowerCase() || "";
  const emailConfirmed = Boolean(user.email_confirmed_at);

  if (!userId) {
    return {
      ok: false,
      status: 401,
      reason: "invalid_token",
      message: "Verified Auth response missing user id.",
    };
  }

  const idAllowed =
    allowedUserIds.length > 0 && allowedUserIds.includes(userId);
  const emailAllowed =
    allowedEmails.length > 0 &&
    email !== "" &&
    emailConfirmed &&
    allowedEmails.includes(email);

  if (!idAllowed && !emailAllowed) {
    return {
      ok: false,
      status: 403,
      reason: "not_owner",
      message:
        allowedEmails.length > 0 &&
        email !== "" &&
        allowedEmails.includes(email) &&
        !emailConfirmed
          ? "Owner email is not confirmed in Tokyo Auth."
          : "Signed-in account is not in the Nexus owner allowlist.",
    };
  }

  const payload = decodeJwtPayload(cleanToken) ?? {};
  const aal = typeof payload.aal === "string" ? payload.aal : null;
  const rawAmr = Array.isArray(payload.amr) ? payload.amr : [];
  const mfaAmr: string[] = [];
  for (const entry of rawAmr) {
    if (typeof entry === "string") {
      mfaAmr.push(entry);
    } else if (
      entry &&
      typeof entry === "object" &&
      typeof (entry as { method?: unknown }).method === "string"
    ) {
      mfaAmr.push((entry as { method: string }).method);
    }
  }

  // Strict second-factor check: bare "otp" (email OTP / magic link) is NEVER counted as MFA.
  const STRICT_MFA_METHODS = new Set(["totp", "webauthn", "mfa/totp"]);
  const mfaVerified =
    aal === "aal2" || mfaAmr.some((m) => STRICT_MFA_METHODS.has(m));

  const verifiedTotpFactor = Array.isArray(user.factors)
    ? user.factors.find(
        (f) => f.factor_type === "totp" && f.status === "verified" && f.id
      )
    : undefined;

  return {
    ok: true,
    session: {
      userId,
      email,
      aal,
      mfaVerified,
      mfaAmr,
      hasVerifiedTotp: Boolean(verifiedTotpFactor?.id),
      totpFactorId: verifiedTotpFactor?.id ?? null,
      accessToken: cleanToken,
    },
  };
}

export async function getOwnerSessionFromRequest(): Promise<OwnerAuthResult> {
  const hdrs = await headers();
  const authHeader = hdrs.get("authorization") ?? "";
  if (authHeader.toLowerCase().startsWith("bearer ")) {
    const bearer = authHeader.slice(7).trim();
    if (bearer) {
      return verifyOwnerToken(bearer);
    }
  }

  const cookieStore = await cookies();
  const cookieToken = cookieStore.get(NEXUS_SESSION_COOKIE)?.value;
  return verifyOwnerToken(cookieToken);
}
