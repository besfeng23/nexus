// Compile helper in CI:
//   pnpm --filter @nexus/command-web exec tsc src/lib/totp-mfa-helpers.ts --module nodenext --moduleResolution nodenext --target ES2022 --outDir /tmp/nexus-mfa-test
// Then run:
//   node --test scripts/test-mfa-helpers.mjs
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { test } from "node:test";
import { pathToFileURL } from "node:url";

const compiledPath = "/tmp/nexus-mfa-test/totp-mfa-helpers.js";
assert.equal(existsSync(compiledPath), true, `Missing compiled helper at ${compiledPath}`);

const { normalizeQrDataUri, classifyMfaVerifyError } = await import(
  pathToFileURL(compiledPath).href
);

test("normalizeQrDataUri injects viewBox and wraps raw SVG as data URI", () => {
  const input = '<svg width="160" height="160"><rect width="160" height="160" /></svg>';
  const expectedSvg = '<svg viewBox="0 0 160 160" width="160" height="160"><rect width="160" height="160" /></svg>';
  assert.equal(
    normalizeQrDataUri(input),
    `data:image/svg+xml;charset=utf-8,${encodeURIComponent(expectedSvg)}`
  );
});

test("normalizeQrDataUri preserves existing viewBox in wrapped SVG", () => {
  const input = '<svg viewBox="0 0 24 24" width="160" height="160"><path d="M0 0h24v24H0z" /></svg>';
  assert.equal(
    normalizeQrDataUri(input),
    `data:image/svg+xml;charset=utf-8,${encodeURIComponent(input)}`
  );
});

test("normalizeQrDataUri normalizes utf-8 and base64 svg data URIs", () => {
  const rawSvg = '<svg width="100" height="100"><rect width="10" height="10" /></svg>';
  const expectedSvg = '<svg viewBox="0 0 100 100" width="100" height="100"><rect width="10" height="10" /></svg>';
  assert.equal(
    normalizeQrDataUri(`data:image/svg+xml;charset=utf-8,${encodeURIComponent(rawSvg)}`),
    `data:image/svg+xml;charset=utf-8,${encodeURIComponent(expectedSvg)}`
  );
  assert.equal(
    normalizeQrDataUri(`data:image/svg+xml;base64,${Buffer.from(rawSvg, "utf8").toString("base64")}`),
    `data:image/svg+xml;base64,${Buffer.from(expectedSvg, "utf8").toString("base64")}`
  );
});

test("normalizeQrDataUri passes through png data URI", () => {
  const input = "data:image/png;base64,iVBORw0KGgo=";
  assert.equal(normalizeQrDataUri(input), input);
});

test("normalizeQrDataUri rejects script and event-handler SVGs", () => {
  assert.equal(normalizeQrDataUri('<svg><script>alert(1)</script></svg>'), null);
  assert.equal(normalizeQrDataUri('<svg onload="alert(1)"><rect width="10" height="10" /></svg>'), null);
  assert.equal(normalizeQrDataUri("data:image/svg+xml;charset=utf-8,%3Cscript%3E1%3C%2Fscript%3E"), null);
  assert.equal(normalizeQrDataUri("not-an-image"), null);
});

test("classifyMfaVerifyError classifies mfa_ip_address_mismatch as retryable 502", () => {
  const res = classifyMfaVerifyError(
    422,
    JSON.stringify({ code: 422, error_code: "mfa_ip_address_mismatch", msg: "secret_token_hint" })
  );
  assert.equal(res.status, 502);
  assert.equal(res.errorCode, "mfa_ip_address_mismatch");
  assert.equal(res.retryableMismatch, true);
  assert.equal(res.message.includes("secret_token_hint"), false);
});

test("classifyMfaVerifyError maps mfa_verification_failed, mfa_challenge_expired, and 429", () => {
  const badCode = classifyMfaVerifyError(422, JSON.stringify({ error_code: "mfa_verification_failed" }));
  assert.equal(badCode.status, 401);
  assert.equal(badCode.retryableMismatch, false);

  const expired = classifyMfaVerifyError(422, JSON.stringify({ error_code: "mfa_challenge_expired" }));
  assert.equal(expired.status, 400);
  assert.equal(expired.retryableMismatch, false);

  const rateLimited = classifyMfaVerifyError(429, JSON.stringify({ error_code: "over_request_rate_limit" }));
  assert.equal(rateLimited.status, 429);
  assert.equal(rateLimited.retryableMismatch, false);
});

test("classifyMfaVerifyError safely handles malformed JSON without echoing raw text", () => {
  const res = classifyMfaVerifyError(500, "<html>raw-upstream-leak</html>");
  assert.equal(res.status, 502);
  assert.equal(res.retryableMismatch, false);
  assert.equal(res.message.includes("raw-upstream-leak"), false);
});
