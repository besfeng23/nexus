import { NextResponse } from "next/server";
import {
  NEXUS_SESSION_COOKIE,
  getOwnerSessionFromRequest,
  isHttpsRequest,
  isSameOrigin,
  verifyOwnerToken,
} from "@/lib/owner-auth";

export const dynamic = "force-dynamic";

function getAuthEnv() {
  const authUrl = (process.env.NEXUS_AUTH_SUPABASE_URL?.trim() || "").replace(
    /\/$/,
    ""
  );
  const authAnonKey = process.env.NEXUS_AUTH_SUPABASE_ANON_KEY?.trim() || "";
  return { authUrl, authAnonKey };
}

/**
 * Safely normalize GoTrue's TOTP qr_code field into a renderable data URI
 * so <img src={qrCode} /> works reliably with zero dangerouslySetInnerHTML.
 */
function normalizeQrDataUri(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith("data:image/svg+xml")) {
    return trimmed;
  }
  if (trimmed.startsWith("data:image/png;base64,")) {
    return trimmed;
  }
  if (trimmed.toLowerCase().startsWith("<svg")) {
    return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(trimmed)}`;
  }
  return null;
}

export async function GET() {
  const auth = await getOwnerSessionFromRequest();
  if (!auth.ok) {
    return NextResponse.json(
      { ok: false, message: auth.message },
      { status: auth.status, headers: { "Cache-Control": "no-store" } }
    );
  }
  return NextResponse.json(
    {
      ok: true,
      aal: auth.session.aal,
      mfaVerified: auth.session.mfaVerified,
      hasVerifiedTotp: auth.session.hasVerifiedTotp,
      factorId: auth.session.totpFactorId,
    },
    { headers: { "Cache-Control": "no-store" } }
  );
}

export async function POST(request: Request) {
  if (!isSameOrigin(request)) {
    return NextResponse.json(
      { ok: false, message: "Cross-origin MFA request blocked." },
      { status: 403 }
    );
  }

  const auth = await getOwnerSessionFromRequest();
  if (!auth.ok) {
    return NextResponse.json(
      { ok: false, message: auth.message },
      { status: auth.status }
    );
  }

  const { authUrl, authAnonKey } = getAuthEnv();
  if (!authUrl || !authAnonKey) {
    return NextResponse.json(
      { ok: false, message: "Owner auth environment variables are not set." },
      { status: 503 }
    );
  }

  let body: { action?: string; factorId?: string; code?: string };
  try {
    body = (await request.json()) as typeof body;
  } catch {
    return NextResponse.json(
      { ok: false, message: "Invalid JSON body." },
      { status: 400 }
    );
  }

  const action = body.action?.trim() || "";
  const baseHeaders = {
    apikey: authAnonKey,
    Authorization: `Bearer ${auth.session.accessToken}`,
    "Content-Type": "application/json",
  };

  if (action === "enroll") {
    const enrollRes = await fetch(`${authUrl}/auth/v1/factors`, {
      method: "POST",
      headers: baseHeaders,
      body: JSON.stringify({
        factor_type: "totp",
        friendly_name: `Nexus Command ${new Date().toISOString().slice(0, 10)}`,
      }),
      cache: "no-store",
    });

    if (!enrollRes.ok) {
      return NextResponse.json(
        {
          ok: false,
          message: `Failed to start TOTP enrollment (HTTP ${enrollRes.status}).`,
        },
        { status: enrollRes.status >= 400 && enrollRes.status < 500 ? 400 : 502 }
      );
    }

    const factor = (await enrollRes.json()) as {
      id?: string;
      totp?: { qr_code?: string; secret?: string; uri?: string };
    };

    const qrCodeUri = factor.totp?.qr_code
      ? normalizeQrDataUri(factor.totp.qr_code)
      : null;

    if (!factor.id || !qrCodeUri || !factor.totp?.secret) {
      return NextResponse.json(
        { ok: false, message: "Auth server returned incomplete TOTP enrollment data." },
        { status: 502 }
      );
    }

    return NextResponse.json(
      {
        ok: true,
        factorId: factor.id,
        qrCode: qrCodeUri,
        secret: factor.totp.secret,
        uri: factor.totp.uri ?? null,
      },
      { headers: { "Cache-Control": "no-store" } }
    );
  }

  if (action === "verify" || action === "confirm") {
    const code = (body.code ?? "").replace(/\s+/g, "");
    if (!/^\d{6}$/.test(code)) {
      return NextResponse.json(
        { ok: false, message: "Enter a valid 6-digit authenticator code." },
        { status: 400 }
      );
    }

    const factorId =
      action === "confirm"
        ? (body.factorId ?? "").trim()
        : (body.factorId ?? "").trim() || auth.session.totpFactorId || "";

    if (!factorId) {
      return NextResponse.json(
        {
          ok: false,
          message: "No verified TOTP factor found. Enroll an authenticator app first.",
        },
        { status: 400 }
      );
    }

    const challengeRes = await fetch(
      `${authUrl}/auth/v1/factors/${encodeURIComponent(factorId)}/challenge`,
      {
        method: "POST",
        headers: baseHeaders,
        body: JSON.stringify({}),
        cache: "no-store",
      }
    );

    if (!challengeRes.ok) {
      return NextResponse.json(
        {
          ok: false,
          message: `Failed to create MFA challenge (HTTP ${challengeRes.status}).`,
        },
        { status: 400 }
      );
    }

    const challenge = (await challengeRes.json()) as { id?: string };
    if (!challenge.id) {
      return NextResponse.json(
        { ok: false, message: "Auth server returned no challenge id." },
        { status: 502 }
      );
    }

    const verifyRes = await fetch(
      `${authUrl}/auth/v1/factors/${encodeURIComponent(factorId)}/verify`,
      {
        method: "POST",
        headers: baseHeaders,
        body: JSON.stringify({
          challenge_id: challenge.id,
          code,
        }),
        cache: "no-store",
      }
    );

    if (!verifyRes.ok) {
      return NextResponse.json(
        { ok: false, message: "Invalid or expired 6-digit TOTP code." },
        { status: 401 }
      );
    }

    const verifyJson = (await verifyRes.json()) as { access_token?: string };
    const upgradedToken = verifyJson.access_token?.trim() || "";
    const check = await verifyOwnerToken(upgradedToken);

    if (!check.ok || !check.session.mfaVerified) {
      return NextResponse.json(
        {
          ok: false,
          message:
            "Token verification did not confirm AAL2 MFA status (fail-closed).",
        },
        { status: 403 }
      );
    }

    const res = NextResponse.json(
      {
        ok: true,
        aal: check.session.aal,
        mfaVerified: check.session.mfaVerified,
        mfaAmr: check.session.mfaAmr,
      },
      { headers: { "Cache-Control": "no-store" } }
    );

    res.cookies.set(NEXUS_SESSION_COOKIE, check.session.accessToken, {
      httpOnly: true,
      secure: isHttpsRequest(request),
      sameSite: "lax",
      path: "/",
      maxAge: 60 * 60, // 1 hour
    });
    return res;
  }

  return NextResponse.json(
    { ok: false, message: "Unsupported MFA action." },
    { status: 400 }
  );
}
