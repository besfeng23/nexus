import { cookies } from "next/headers";
import { NextResponse } from "next/server";
import { NEXUS_SESSION_COOKIE, verifyOwnerToken } from "@/lib/owner-auth";

export const dynamic = "force-dynamic";

function isSameOrigin(request: Request): boolean {
  const origin = request.headers.get("origin");
  if (!origin) return false;
  let originHost: string;
  try {
    originHost = new URL(origin).host.toLowerCase();
  } catch {
    return false;
  }
  const forwardedHost = request.headers.get("x-forwarded-host")?.split(",")[0]?.trim();
  const hostHeader = request.headers.get("host")?.trim();
  const expectedHost = (forwardedHost || hostHeader || "").toLowerCase();
  return Boolean(expectedHost) && originHost === expectedHost;
}

function isHttpsRequest(request: Request): boolean {
  const proto = request.headers.get("x-forwarded-proto")?.split(",")[0]?.trim();
  if (proto) return proto.toLowerCase() === "https";
  if (request.url.toLowerCase().startsWith("https://")) return true;
  return process.env.NODE_ENV === "production";
}

export async function POST(request: Request) {
  if (!isSameOrigin(request)) {
    return NextResponse.json(
      { ok: false, message: "Cross-origin session request blocked." },
      { status: 403 }
    );
  }

  const authUrl = (process.env.NEXUS_AUTH_SUPABASE_URL?.trim() || "").replace(
    /\/$/,
    ""
  );
  const authAnonKey = process.env.NEXUS_AUTH_SUPABASE_ANON_KEY?.trim() || "";
  if (!authUrl || !authAnonKey) {
    return NextResponse.json(
      { ok: false, message: "Owner auth environment variables are not set." },
      { status: 503 }
    );
  }

  let body: { email?: string; password?: string; accessToken?: string };
  try {
    body = (await request.json()) as typeof body;
  } catch {
    return NextResponse.json(
      { ok: false, message: "Invalid JSON body." },
      { status: 400 }
    );
  }

  let accessToken = body.accessToken?.trim() || "";

  if (!accessToken) {
    const email = body.email?.trim() || "";
    const password = body.password || "";
    if (!email || !password) {
      return NextResponse.json(
        { ok: false, message: "Email and password (or accessToken) required." },
        { status: 400 }
      );
    }

    const tokenRes = await fetch(
      `${authUrl}/auth/v1/token?grant_type=password`,
      {
        method: "POST",
        headers: {
          apikey: authAnonKey,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ email, password }),
        cache: "no-store",
      }
    );

    if (!tokenRes.ok) {
      return NextResponse.json(
        { ok: false, message: "Invalid email or password." },
        { status: 401 }
      );
    }

    const tokenJson = (await tokenRes.json()) as { access_token?: string };
    accessToken = tokenJson.access_token?.trim() || "";
  }

  const check = await verifyOwnerToken(accessToken);
  if (!check.ok) {
    return NextResponse.json(
      { ok: false, message: check.message },
      { status: check.status }
    );
  }

  const res = NextResponse.json({
    ok: true,
    userId: check.session.userId,
    email: check.session.email,
    aal: check.session.aal,
    mfaVerified: check.session.mfaVerified,
  });

  res.cookies.set(NEXUS_SESSION_COOKIE, check.session.accessToken, {
    httpOnly: true,
    secure: isHttpsRequest(request),
    sameSite: "lax",
    path: "/",
    maxAge: 60 * 60, // 1 hour
  });
  return res;
}

export async function DELETE(request: Request) {
  if (!isSameOrigin(request)) {
    return NextResponse.json(
      { ok: false, message: "Cross-origin sign-out request blocked." },
      { status: 403 }
    );
  }

  const authUrl = (process.env.NEXUS_AUTH_SUPABASE_URL?.trim() || "").replace(
    /\/$/,
    ""
  );
  const authAnonKey = process.env.NEXUS_AUTH_SUPABASE_ANON_KEY?.trim() || "";
  const cookieStore = await cookies();
  const currentToken = cookieStore.get(NEXUS_SESSION_COOKIE)?.value?.trim();

  if (authUrl && authAnonKey && currentToken) {
    try {
      await fetch(`${authUrl}/auth/v1/logout`, {
        method: "POST",
        headers: {
          apikey: authAnonKey,
          Authorization: `Bearer ${currentToken}`,
        },
        cache: "no-store",
      });
    } catch {
      // Proceed to clear local cookie even if remote logout request fails
    }
  }

  const res = NextResponse.json({ ok: true });
  res.cookies.set(NEXUS_SESSION_COOKIE, "", {
    httpOnly: true,
    secure: isHttpsRequest(request),
    sameSite: "lax",
    path: "/",
    maxAge: 0,
  });
  return res;
}
