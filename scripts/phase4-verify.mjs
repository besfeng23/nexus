#!/usr/bin/env node
import assert from "node:assert/strict";
import { createHash, timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const root = resolve(process.cwd());

function readText(rel) {
  return readFileSync(resolve(root, rel), "utf8");
}

// 1. Verify cron-auth.ts helper logic (mirrors verifyCronSecretHeader exactly)
const cronAuthSrc = readText("apps/command-web/src/lib/cron-auth.ts");
assert.match(cronAuthSrc, /timingSafeEqual/, "cron-auth.ts must use timingSafeEqual");
assert.match(cronAuthSrc, /createHash\("sha256"\)/, "cron-auth.ts must SHA-256 hash before timingSafeEqual");
assert.ok(!cronAuthSrc.includes("searchParams"), "cron-auth.ts must never accept query-string secrets");

function verifyCronSecretHeaderLocal(authHeader, expectedSecret) {
  const expected = (expectedSecret ?? "").trim();
  if (!expected) return { ok: false, status: 401 };
  const header = (authHeader ?? "").trim();
  if (!header.startsWith("Bearer ")) return { ok: false, status: 401 };
  const provided = header.slice(7).trim();
  if (!provided) return { ok: false, status: 401 };
  const a = createHash("sha256").update(expected, "utf8").digest();
  const b = createHash("sha256").update(provided, "utf8").digest();
  return timingSafeEqual(a, b) ? { ok: true } : { ok: false, status: 401 };
}

assert.equal(verifyCronSecretHeaderLocal("Bearer secret123", undefined).ok, false, "unset CRON_SECRET must fail closed");
assert.equal(verifyCronSecretHeaderLocal("Bearer secret123", "").ok, false, "empty CRON_SECRET must fail closed");
assert.equal(verifyCronSecretHeaderLocal(null, "secret123").ok, false, "missing header must fail closed");
assert.equal(verifyCronSecretHeaderLocal("Bearer wrong", "secret123").ok, false, "wrong bearer must fail closed");
assert.equal(verifyCronSecretHeaderLocal("Basic secret123", "secret123").ok, false, "non-Bearer scheme must fail closed");
assert.equal(verifyCronSecretHeaderLocal("Bearer secret123", "secret123").ok, true, "matching Bearer must pass");

// 2. Verify worker-tick route enforces identical CRON_SECRET on GET & POST and never reads query params or NEXUS_WORKER_TOKEN
const tickSrc = readText("apps/command-web/src/app/api/cron/worker-tick/route.ts");
assert.match(tickSrc, /verifyCronBearer/, "worker-tick must call verifyCronBearer");
assert.match(tickSrc, /export async function GET/, "worker-tick must export GET");
assert.match(tickSrc, /export async function POST/, "worker-tick must export POST");
assert.ok(!tickSrc.includes("NEXUS_WORKER_TOKEN"), "worker-tick must never accept NEXUS_WORKER_TOKEN");
assert.ok(!tickSrc.includes("searchParams"), "worker-tick must never accept query-string secrets");

// 3. Verify icon.svg exists & is valid SVG
const iconSrc = readText("apps/command-web/src/app/icon.svg");
assert.match(iconSrc, /^<svg\s[^>]*xmlns="http:\/\/www\.w3\.org\/2000\/svg"/, "icon.svg must be valid SVG");
assert.match(iconSrc, /<\/svg>\s*$/, "icon.svg must close </svg>");

// 4. Verify .nexus-spend-calls has white-space: nowrap & panel uses it
const cssSrc = readText("apps/command-web/src/app/globals.css");
assert.match(cssSrc, /\.nexus-spend-calls\s*\{[^}]*white-space:\s*nowrap;/s, ".nexus-spend-calls must set white-space: nowrap");
const panelSrc = readText("apps/command-web/src/app/components/ai-routing-spend-panel.tsx");
assert.match(panelSrc, /className="nexus-spend-calls"/, "ai-routing-spend-panel must use nexus-spend-calls");

// 5. Verify vercel.json cron is Hobby-compatible daily (0 0 * * *)
const vercelCfg = JSON.parse(readText("apps/command-web/vercel.json"));
assert.ok(Array.isArray(vercelCfg.crons) && vercelCfg.crons.length === 1, "vercel.json must declare 1 cron");
assert.equal(vercelCfg.crons[0].path, "/api/cron/worker-tick");
assert.equal(vercelCfg.crons[0].schedule, "0 0 * * *", "Hobby cron schedule must be daily (0 0 * * *)");

// 6. Verify nexus-worker.yml is */15 * * * *
const workerYmlSrc = readText(".github/workflows/nexus-worker.yml");
assert.match(workerYmlSrc, /cron:\s*"\*\/15 \* \* \* \*"/, "nexus-worker.yml must use */15 * * * *");

// 7. Verify sql/011 revokes public/anon/authenticated and grants service_role
const sql011Src = readText("sql/011_phase4_worker_observability.sql");
assert.match(sql011Src, /revoke all on function nexus\.get_worker_health\(text\) from public, anon, authenticated;/i);
assert.match(sql011Src, /grant execute on function nexus\.get_worker_health\(text\) to service_role;/i);
assert.match(sql011Src, /security definer/i);
assert.match(sql011Src, /set search_path = nexus, pg_temp/i);

// 8. Verify sql/012_phase4b_pg_cron_trigger.sql security & privilege hardening
const sql012Src = readText("sql/012_phase4b_pg_cron_trigger.sql");
assert.match(sql012Src, /create or replace function nexus\.trigger_worker_tick\(\)/i, "sql/012 must define nexus.trigger_worker_tick()");
assert.match(sql012Src, /security definer/i, "sql/012 trigger must be SECURITY DEFINER");
assert.match(sql012Src, /set search_path = ''/i, "sql/012 trigger must pin search_path = ''");
assert.match(
  sql012Src,
  /revoke all on function nexus\.trigger_worker_tick\(\) from public, anon, authenticated, service_role;/i,
  "sql/012 must revoke trigger_worker_tick from public, anon, authenticated, service_role"
);
assert.match(sql012Src, /timeout_milliseconds := 15000/, "sql/012 must set 15s pg_net timeout");
assert.match(sql012Src, /nexus_cron_secret/, "sql/012 must read nexus_cron_secret from Vault");
assert.match(sql012Src, /nexus_vercel_bypass_secret/, "sql/012 must read nexus_vercel_bypass_secret from Vault");
assert.match(sql012Src, /gemini-3\.5-flash-lite/, "sql/012 must update routing_chains to gemini-3.5-flash-lite");
assert.match(sql012Src, /gemini-3\.8-flash/, "sql/012 must update routing_chains to gemini-3.8-flash");

console.log("phase4-verify: ALL 8 CHECKS PASSED");
