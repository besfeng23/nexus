import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { compileConstitution, evaluatePolicyDecision } from "../compiler.js";
import { issueCapabilityToken } from "../capability-token.js";
import { verifyNexusPepToken, type JtiReplayStore } from "../../../../pandoras-box-patch/src/middleware/nexus-pep.js";

class InMemoryJtiStore implements JtiReplayStore {
  private seen = new Set<string>();
  async consume(jti: string): Promise<boolean> {
    if (this.seen.has(jti)) return false;
    this.seen.add(jti);
    return true;
  }
}

export async function runStep4SelfTest() {
  // 1. Constitution rejects overlay loosening global mandatory deny
  assert.throws(() =>
    compileConstitution("1.0.0", [
      {
        rule_key: "deny_aws_services",
        precedence_layer: "global_mandatory",
        effect: "deny",
        capability_pattern: "aws.*",
        resource_pattern: "*",
        rationale: "Zero AWS",
      },
      {
        rule_key: "bad_overlay",
        precedence_layer: "project_overlay",
        effect: "allow",
        capability_pattern: "aws.bedrock",
        resource_pattern: "euroblend/*",
        rationale: "Should be rejected",
      },
    ])
  );

  // 2. Valid compilation + fail-closed default
  const compiled = compileConstitution("1.0.0", [
    {
      rule_key: "euroblend_deny_1064",
      precedence_layer: "project_overlay",
      effect: "deny",
      capability_pattern: "content.publish.*",
      resource_pattern: "contains:1064",
      rationale: "Brand blacklist",
    },
  ]);
  assert.equal(evaluatePolicyDecision(compiled, "unknown.tool", "*").effect, "deny");

  // 3. Ed25519 Capability Token + PEP verification + replay block
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const privPem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
  const pubPem = publicKey.export({ type: "spki", format: "pem" }).toString();

  const { token } = issueCapabilityToken(
    {
      org_id: "org_pandora",
      project_id: "00000000-0000-4000-8000-000000000002",
      agent_id: "euroblend-chief",
      capability_id: "domain.dns.update",
      resource_pattern: "drinkeuroblend.com/*",
      approval_id: "00000000-0000-4000-8000-000000000999",
      plan_hash: "a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4",
      policy_version: "1.0.0",
      ttlSeconds: 180,
    },
    privPem
  );

  const store = new InMemoryJtiStore();
  const ok = await verifyNexusPepToken({
    token,
    capabilityId: "domain.dns.update",
    resource: "drinkeuroblend.com/dkim",
    publicKeyPem: pubPem,
    replayStore: store,
  });
  assert.equal(ok.allowed, true);

  const replay = await verifyNexusPepToken({
    token,
    capabilityId: "domain.dns.update",
    resource: "drinkeuroblend.com/dkim",
    publicKeyPem: pubPem,
    replayStore: store,
  });
  assert.equal(replay.allowed, false);
  assert.equal(replay.reason, "token_replayed");

  return "STEP_4_SELF_TEST_PASSED";
}
