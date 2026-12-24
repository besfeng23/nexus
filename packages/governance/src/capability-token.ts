import { createPrivateKey, createPublicKey, randomUUID, sign, verify } from "node:crypto";
import {
  CapabilityTokenClaimsSchema,
  type CapabilityTokenClaims,
} from "../../contracts/src/index.js";

export interface IssueTokenInput {
  org_id: string;
  project_id: string;
  agent_id: string;
  capability_id: string;
  resource_pattern: string;
  approval_id: string;
  plan_hash: string;
  policy_version: string;
  ttlSeconds?: number; // clamped/validated to 60..300s
}

function toBase64Url(input: Buffer | string): string {
  return Buffer.from(input).toString("base64url");
}

function fromBase64Url(input: string): Buffer {
  return Buffer.from(input, "base64url");
}

/**
 * Deterministic PDP Ed25519 Capability Token issuer.
 * Compact format: `nx1.<base64url(claims_json)>.<base64url(ed25519_sig)>`
 * Private key MUST come from Vault / runtime secret manager (never logged or committed).
 */
export function issueCapabilityToken(
  input: IssueTokenInput,
  privateKeyPem: string
): { token: string; claims: CapabilityTokenClaims } {
  const nowSec = Math.floor(Date.now() / 1000);
  const ttl = input.ttlSeconds ?? 180;

  const claims = CapabilityTokenClaimsSchema.parse({
    org_id: input.org_id,
    project_id: input.project_id,
    agent_id: input.agent_id,
    capability_id: input.capability_id,
    resource_pattern: input.resource_pattern,
    approval_id: input.approval_id,
    plan_hash: input.plan_hash,
    policy_version: input.policy_version,
    jti: randomUUID(),
    iat: nowSec,
    exp: nowSec + ttl,
  });

  const payloadB64 = toBase64Url(JSON.stringify(claims));
  const signingInput = `nx1.${payloadB64}`;
  const key = createPrivateKey(privateKeyPem);
  const sig = sign(null, Buffer.from(signingInput, "utf8"), key);

  return {
    token: `${signingInput}.${toBase64Url(sig)}`,
    claims,
  };
}

/**
 * Verifies Ed25519 signature and Zod claim invariants.
 * Returns null if anything fails (fail-closed).
 */
export function verifyCapabilityTokenSignature(
  token: string,
  publicKeyPem: string
): CapabilityTokenClaims | null {
  try {
    const parts = token.split(".");
    if (parts.length !== 3 || parts[0] !== "nx1") return null;

    const [, payloadB64, sigB64] = parts;
    const signingInput = `nx1.${payloadB64}`;
    const key = createPublicKey(publicKeyPem);
    const sigOk = verify(null, Buffer.from(signingInput, "utf8"), key, fromBase64Url(sigB64));
    if (!sigOk) return null;

    const parsed = JSON.parse(fromBase64Url(payloadB64).toString("utf8"));
    return CapabilityTokenClaimsSchema.parse(parsed);
  } catch {
    return null;
  }
}
