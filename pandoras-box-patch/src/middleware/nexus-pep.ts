import { createPublicKey, verify } from "node:crypto";

export interface PepTokenClaims {
  org_id: string;
  project_id: string;
  agent_id: string;
  capability_id: string;
  resource_pattern: string;
  approval_id: string;
  plan_hash: string;
  policy_version: string;
  jti: string;
  iat: number;
  exp: number;
}

export interface JtiReplayStore {
  /** Atomically records jti with TTL; returns false if already seen (replay). */
  consume(jti: string, expiresAtSec: number): Promise<boolean>;
}

export interface PepVerificationRequest {
  token: string | undefined;
  capabilityId: string;
  resource: string;
  publicKeyPem: string;
  replayStore: JtiReplayStore;
  nowSec?: number;
}

export interface PepVerificationResult {
  allowed: boolean;
  reason?: string;
  claims?: PepTokenClaims;
}

function matchesPattern(pattern: string, target: string): boolean {
  if (pattern === "*") return true;
  if (pattern.endsWith("*")) return target.startsWith(pattern.slice(0, -1));
  return pattern === target;
}

/**
 * Fail-closed Policy Enforcement Point (PEP) middleware for `besfeng23/pandoras-box`.
 * Blocks any consequential tool call from a Nexus agent unless it presents a valid,
 * unexpired, non-replayed Ed25519 Capability Token bound to the exact capability & resource.
 */
export async function verifyNexusPepToken(
  req: PepVerificationRequest
): Promise<PepVerificationResult> {
  try {
    if (!req.token || typeof req.token !== "string") {
      return { allowed: false, reason: "missing_capability_token" };
    }

    const parts = req.token.split(".");
    if (parts.length !== 3 || parts[0] !== "nx1") {
      return { allowed: false, reason: "malformed_capability_token" };
    }

    const [, payloadB64, sigB64] = parts;
    const key = createPublicKey(req.publicKeyPem);
    const sigOk = verify(
      null,
      Buffer.from(`nx1.${payloadB64}`, "utf8"),
      key,
      Buffer.from(sigB64, "base64url")
    );
    if (!sigOk) {
      return { allowed: false, reason: "invalid_signature" };
    }

    const claims = JSON.parse(Buffer.from(payloadB64, "base64url").toString("utf8")) as PepTokenClaims;
    const now = req.nowSec ?? Math.floor(Date.now() / 1000);

    // Enforce 60..300s TTL bound
    const ttl = claims.exp - claims.iat;
    if (typeof ttl !== "number" || ttl < 60 || ttl > 300) {
      return { allowed: false, reason: "invalid_ttl_window" };
    }
    if (now < claims.iat - 5) {
      return { allowed: false, reason: "token_not_yet_valid" };
    }
    if (now >= claims.exp) {
      return { allowed: false, reason: "token_expired" };
    }

    if (claims.capability_id !== req.capabilityId) {
      return { allowed: false, reason: "capability_mismatch" };
    }
    if (!matchesPattern(claims.resource_pattern, req.resource)) {
      return { allowed: false, reason: "resource_out_of_scope" };
    }

    // One-time claim replay protection
    const fresh = await req.replayStore.consume(claims.jti, claims.exp);
    if (!fresh) {
      return { allowed: false, reason: "token_replayed" };
    }

    return { allowed: true, claims };
  } catch {
    return { allowed: false, reason: "pep_verification_error" };
  }
}
