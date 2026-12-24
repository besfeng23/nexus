import http from "node:http";
import https from "node:https";
import { NextResponse } from "next/server";
import {
  NEXUS_SESSION_COOKIE,
  getOwnerSessionFromRequest,
  isHttpsRequest,
  isSameOrigin,
  verifyOwnerToken,
} from "@/lib/owner-auth";
import { classifyMfaVerifyError, normalizeQrDataUri } from "@/lib/totp-mfa-helpers";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const REQUEST_TIMEOUT_MS = 15_000;
const SIX_DIGIT_CODE_RE = /^\d{6}$/;

const NO_STORE_HEADERS = {
  "Cache-Control": "no-store, max-age=0",
};

interface RawAuthResponse {
  status: number;
  bodyText: string;
  json: Record<string, unknown> | null;
}

function getAuthEnv() {
  const authUrl = (process.env.NEXUS_AUTH_SUPABASE_URL?.trim() || "").replace(
    /\/+$/,
    ""
  );
  const authAnonKey = process.env.NEXUS_AUTH_SUPABASE_ANON_KEY?.trim() || "";
  return { authUrl, authAnonKey };
}

function createPinnedAgents() {
  return {
    httpsAgent: new https.Agent({ keepAlive: true, maxSockets: 1, family: 4 }),
    httpAgent: new http.Agent({ keepAlive: true, maxSockets: 1, family: 4 }),
    destroy() {
      this.httpsAgent.destroy();
      this.httpAgent.destroy();
    },
  };
}

function pinnedRequest(
  agents: ReturnType<typeof createPinnedAgents>,
  targetUrl: string,
  method: "GET" | "POST",
  headers: Record<string, string>,
  payload?: string
): Promise<RawAuthResponse> {
  return new Promise((resolve, reject) => {
    const parsed = new URL(targetUrl);
    const isHttps = parsed.protocol === "https:";
    const transport = isHttps ? https : http;
    const agent = isHttps ? agents.httpsAgent : agents.httpAgent;

    const req = transport.request(
      {
        protocol: parsed.protocol,
        hostname: parsed.hostname,
        port: parsed.port || (isHttps ? 443 : 80),
        path: `${parsed.pathname}${parsed.search}`,
        method,
        agent,
        headers: {
          ...headers,
          ...(payload !== undefined
            ? { "Content-Length": Buffer.byteLength(payload, "utf8").toString() }
            : {}),
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => {
          const bodyText = Buffer.concat(chunks).toString("utf8");
          let json: Record<string, unknown> | null = null;
          if (bodyText.trim().length > 0) {
            try {
              const parsedJson: unknown = JSON.parse(bodyText);
              if (
                parsedJson &&
                typeof parsedJson === "object" &&
                !Array.isArray(parsedJson)
              ) {
                json = parsedJson as Record<string, unknown>;
              }
            } catch {
              json = null;
            }
          }
          resolve({
            status: res.statusCode ?? 502,
            bodyText,
            json,
          });
        });
      }
    );

    req.setTimeout(REQUEST_TIMEOUT_MS, () => {
      req.destroy(new Error("mfa_upstream_timeout"));
    });

    req.on("error", (err) => reject(err));

    if (payload !== undefined) {
      req.write(payload);
    }
    req.end();
  });
}

export async function GET() {
  const auth = await getOwnerSessionFromRequest();
  if (!auth.ok) {
    return NextResponse.json(
      { ok: false, message: auth.message },
      { status: auth.status, headers: NO_STORE_HEADERS }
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
    { headers: NO_STORE_HEADERS }
  );
}

export async function POST(request: Request) {
  if (!isSameOrigin(request)) {
    return NextResponse.json(
      { ok: false, message: "Cross-origin MFA request blocked." },
      { status: 403, headers: NO_STORE_HEADERS }
    );
  }

  const auth = await getOwnerSessionFromRequest();
  if (!auth.ok) {
    return NextResponse.json(
      { ok: false, message: auth.message },
      { status: auth.status, headers: NO_STORE_HEADERS }
    );
  }

  const { authUrl, authAnonKey } = getAuthEnv();
  if (!authUrl || !authAnonKey) {
    return NextResponse.json(
      { ok: false, message: "Owner auth environment variables are not set." },
      { status: 503, headers: NO_STORE_HEADERS }
    );
  }

  let body: { action?: string; factorId?: string; code?: string };
  try {
    const parsed: unknown = await request.json();
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return NextResponse.json(
        { ok: false, message: "Invalid JSON body." },
        { status: 400, headers: NO_STORE_HEADERS }
      );
    }
    body = parsed as typeof body;
  } catch {
    return NextResponse.json(
      { ok: false, message: "Invalid JSON body." },
      { status: 400, headers: NO_STORE_HEADERS }
    );
  }

  const action = typeof body.action === "string" ? body.action.trim() : "";
  const baseHeaders = {
    apikey: authAnonKey,
    Authorization: `Bearer ${auth.session.accessToken}`,
    "Content-Type": "application/json",
    Accept: "application/json",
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
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });

    if (!enrollRes.ok) {
      return NextResponse.json(
        {
          ok: false,
          message: `Failed to start TOTP enrollment (HTTP ${enrollRes.status}).`,
        },
        {
          status: enrollRes.status >= 400 && enrollRes.status < 500 ? 400 : 502,
          headers: NO_STORE_HEADERS,
        }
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
        { status: 502, headers: NO_STORE_HEADERS }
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
      { headers: NO_STORE_HEADERS }
    );
  }

  if (action === "verify" || action === "confirm") {
    const code = (typeof body.code === "string" ? body.code : "").replace(/\s+/g, "");
    if (!SIX_DIGIT_CODE_RE.test(code)) {
      return NextResponse.json(
        { ok: false, message: "Enter a valid 6-digit authenticator code." },
        { status: 400, headers: NO_STORE_HEADERS }
      );
    }

    const rawFactorId = typeof body.factorId === "string" ? body.factorId.trim() : "";
    const factorId =
      action === "confirm"
        ? rawFactorId
        : rawFactorId || auth.session.totpFactorId || "";

    if (!factorId) {
      return NextResponse.json(
        {
          ok: false,
          message: "No verified TOTP factor found. Enroll an authenticator app first.",
        },
        { status: 400, headers: NO_STORE_HEADERS }
      );
    }

    const agents = createPinnedAgents();
    try {
      async function runChallengeAndVerify(): Promise<
        | { ok: true; data: Record<string, unknown> }
        | { ok: false; classified: ReturnType<typeof classifyMfaVerifyError> }
      > {
        const challengeRes = await pinnedRequest(
          agents,
          `${authUrl}/auth/v1/factors/${encodeURIComponent(factorId)}/challenge`,
          "POST",
          baseHeaders,
          "{}"
        );

        if (
          challengeRes.status < 200 ||
          challengeRes.status >= 300 ||
          !challengeRes.json
        ) {
          return {
            ok: false,
            classified: classifyMfaVerifyError(
              challengeRes.status,
              challengeRes.bodyText
            ),
          };
        }

        const challengeId =
          typeof challengeRes.json.id === "string"
            ? challengeRes.json.id.trim()
            : "";
        if (!challengeId) {
          return {
            ok: false,
            classified: {
              status: 502,
              errorCode: "missing_challenge_id",
              message: "Auth server returned no challenge id.",
              retryableMismatch: false,
            },
          };
        }

        const verifyRes = await pinnedRequest(
          agents,
          `${authUrl}/auth/v1/factors/${encodeURIComponent(factorId)}/verify`,
          "POST",
          baseHeaders,
          JSON.stringify({
            challenge_id: challengeId,
            code,
          })
        );

        if (verifyRes.status < 200 || verifyRes.status >= 300 || !verifyRes.json) {
          return {
            ok: false,
            classified: classifyMfaVerifyError(
              verifyRes.status,
              verifyRes.bodyText
            ),
          };
        }

        return { ok: true, data: verifyRes.json };
      }

      let attempt = await runChallengeAndVerify();
      if (!attempt.ok && attempt.classified.retryableMismatch) {
        attempt = await runChallengeAndVerify();
      }

      if (!attempt.ok) {
        return NextResponse.json(
          {
            ok: false,
            errorCode: attempt.classified.errorCode,
            message: attempt.classified.message,
          },
          { status: attempt.classified.status, headers: NO_STORE_HEADERS }
        );
      }

      const upgradedToken =
        typeof attempt.data.access_token === "string"
          ? attempt.data.access_token.trim()
          : "";
      const check = await verifyOwnerToken(upgradedToken);

      if (!check.ok || !check.session.mfaVerified) {
        return NextResponse.json(
          {
            ok: false,
            errorCode: "aal2_verification_failed",
            message:
              "Token verification did not confirm AAL2 MFA status (fail-closed).",
          },
          { status: 403, headers: NO_STORE_HEADERS }
        );
      }

      const res = NextResponse.json(
        {
          ok: true,
          aal: check.session.aal,
          mfaVerified: check.session.mfaVerified,
          mfaAmr: check.session.mfaAmr,
        },
        { headers: NO_STORE_HEADERS }
      );

      res.cookies.set(NEXUS_SESSION_COOKIE, check.session.accessToken, {
        httpOnly: true,
        secure: isHttpsRequest(request),
        sameSite: "lax",
        path: "/",
        maxAge: 60 * 60,
      });
      return res;
    } catch {
      return NextResponse.json(
        {
          ok: false,
          errorCode: "mfa_upstream_error",
          message: "Could not reach authentication provider for MFA verification.",
        },
        { status: 502, headers: NO_STORE_HEADERS }
      );
    } finally {
      agents.destroy();
    }
  }

  return NextResponse.json(
    { ok: false, message: "Unsupported MFA action." },
    { status: 400, headers: NO_STORE_HEADERS }
  );
}
