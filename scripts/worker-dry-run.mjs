#!/usr/bin/env node
import { createHash } from "node:crypto";

const WORKER_ID_RE = /^[a-zA-Z0-9._:-]{3,80}$/;
const DEFAULT_BASE_URL = "https://nexus.sincera.chat";
const DEFAULT_WORKER_ID = "dry-run-worker-01";
const DEFAULT_ORG_ID = "mbanatao";
const DEFAULT_LEASE_SECONDS = 120;
const REQUEST_TIMEOUT_MS = 15_000;

function printHelp() {
  const help = [
    "Usage: node scripts/worker-dry-run.mjs [options]",
    "",
    "Options:",
    "  --base-url <url>       Target base URL (default: NEXUS_BASE_URL or https://nexus.sincera.chat)",
    "  --worker-id <id>       Worker ID [a-zA-Z0-9._:-]{3,80} (default: NEXUS_WORKER_ID or dry-run-worker-01)",
    "  --org-id <org>         Organization ID (default: mbanatao)",
    "  --lease-seconds <sec>  Lease duration 30..3600 (default: 120)",
    "  --dry-run              Read-only readiness check (default mode)",
    "  --probe-auth           In dry-run mode, probe unauthenticated readiness & claim for 401/302",
    "  --execute              Opt-in live worker smoke loop (requires NEXUS_WORKER_TOKEN)",
    "  --help                 Show this help message",
  ].join("\n");
  process.stdout.write(`${help}\n`);
}

function parseArgs(argv) {
  const opts = {
    baseUrl: process.env.NEXUS_BASE_URL || DEFAULT_BASE_URL,
    workerId: process.env.NEXUS_WORKER_ID || DEFAULT_WORKER_ID,
    orgId: DEFAULT_ORG_ID,
    leaseSeconds: DEFAULT_LEASE_SECONDS,
    mode: "dry-run",
    probeAuth: false,
    help: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--help" || arg === "-h") {
      opts.help = true;
    } else if (arg === "--dry-run") {
      opts.mode = "dry-run";
    } else if (arg === "--execute") {
      opts.mode = "execute";
    } else if (arg === "--probe-auth") {
      opts.probeAuth = true;
    } else if (arg === "--base-url") {
      const val = argv[i + 1];
      if (!val) return { error: "missing_value:--base-url" };
      opts.baseUrl = val;
      i += 1;
    } else if (arg.startsWith("--base-url=")) {
      opts.baseUrl = arg.slice("--base-url=".length);
    } else if (arg === "--worker-id") {
      const val = argv[i + 1];
      if (!val) return { error: "missing_value:--worker-id" };
      opts.workerId = val;
      i += 1;
    } else if (arg.startsWith("--worker-id=")) {
      opts.workerId = arg.slice("--worker-id=".length);
    } else if (arg === "--org-id") {
      const val = argv[i + 1];
      if (!val) return { error: "missing_value:--org-id" };
      opts.orgId = val;
      i += 1;
    } else if (arg.startsWith("--org-id=")) {
      opts.orgId = arg.slice("--org-id=".length);
    } else if (arg === "--lease-seconds") {
      const val = argv[i + 1];
      if (!val) return { error: "missing_value:--lease-seconds" };
      opts.leaseSeconds = Number.parseInt(val, 10);
      i += 1;
    } else if (arg.startsWith("--lease-seconds=")) {
      opts.leaseSeconds = Number.parseInt(arg.slice("--lease-seconds=".length), 10);
    } else {
      return { error: `unknown_flag:${arg}` };
    }
  }

  let parsedUrl;
  try {
    parsedUrl = new URL(opts.baseUrl);
  } catch {
    return { error: "invalid_base_url" };
  }
  if (parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:") {
    return { error: "invalid_base_url_protocol" };
  }
  const normalizedBaseUrl = parsedUrl.toString().replace(/\/+$/, "");

  if (!WORKER_ID_RE.test(opts.workerId)) {
    return { error: "invalid_worker_id" };
  }

  const orgId = String(opts.orgId || "").trim();
  if (!orgId) {
    return { error: "invalid_org_id" };
  }

  const rawLease = Number.isFinite(opts.leaseSeconds) ? opts.leaseSeconds : DEFAULT_LEASE_SECONDS;
  const leaseSeconds = Math.min(3600, Math.max(30, Math.trunc(rawLease)));

  return {
    opts: {
      baseUrl: normalizedBaseUrl,
      workerId: opts.workerId,
      orgId,
      leaseSeconds,
      mode: opts.mode,
      probeAuth: opts.probeAuth,
      help: opts.help,
    },
  };
}

function buildHeaders({ bearerToken, contentTypeJson = false }) {
  const headers = {
    Accept: "application/json",
  };
  if (contentTypeJson) {
    headers["Content-Type"] = "application/json";
  }
  if (bearerToken) {
    headers.Authorization = `Bearer ${bearerToken}`;
  }
  const bypassSecret = (process.env.VERCEL_AUTOMATION_BYPASS_SECRET || "").trim();
  if (bypassSecret) {
    headers["x-vercel-protection-bypass"] = bypassSecret;
  }
  return headers;
}

async function fetchJsonOrText(url, init) {
  const res = await fetch(url, {
    ...init,
    redirect: "manual",
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = null;
  }
  const location = res.headers.get("location");
  const isSsoRedirect = res.status >= 300 && res.status < 400;
  return { status: res.status, json, text, location, isSsoRedirect };
}

function sha256Hex(input) {
  return createHash("sha256").update(input).digest("hex");
}

async function runDryRun(opts) {
  const runtimeReadToken = (process.env.NEXUS_RUNTIME_READ_TOKEN || "").trim();
  const workerTokenConfigured = Boolean((process.env.NEXUS_WORKER_TOKEN || "").trim());
  const bypassConfigured = Boolean((process.env.VERCEL_AUTOMATION_BYPASS_SECRET || "").trim());

  const missingEnv = [];
  if (!runtimeReadToken) missingEnv.push("NEXUS_RUNTIME_READ_TOKEN");
  if (!workerTokenConfigured) missingEnv.push("NEXUS_WORKER_TOKEN");

  const readinessUrl = `${opts.baseUrl}/api/worker/readiness`;
  const readinessRes = await fetchJsonOrText(readinessUrl, {
    method: "GET",
    headers: buildHeaders({ bearerToken: runtimeReadToken || null }),
  });

  const summary = {
    mode: "dry-run",
    base_url: opts.baseUrl,
    worker_id: opts.workerId,
    org_id: opts.orgId,
    bypass_header_sent: bypassConfigured,
    missing_env_vars: missingEnv,
    readiness: {
      status: readinessRes.status,
      sso_redirect: readinessRes.isSsoRedirect,
      location: readinessRes.location || null,
      body: readinessRes.json ?? { non_json_body: readinessRes.text.slice(0, 240) },
    },
  };

  if (opts.probeAuth) {
    const unauthReadiness = await fetchJsonOrText(`${opts.baseUrl}/api/worker/readiness`, {
      method: "GET",
      headers: buildHeaders({ bearerToken: null }),
    });
    const unauthClaim = await fetchJsonOrText(`${opts.baseUrl}/api/worker/claim`, {
      method: "POST",
      headers: buildHeaders({ bearerToken: null, contentTypeJson: true }),
      body: JSON.stringify({}),
    });

    const readinessFailClosed =
      unauthReadiness.status === 401 || unauthReadiness.isSsoRedirect;
    const claimFailClosed = unauthClaim.status === 401 || unauthClaim.isSsoRedirect;

    summary.auth_probe = {
      readiness_status: unauthReadiness.status,
      readiness_fail_closed: readinessFailClosed,
      claim_status: unauthClaim.status,
      claim_fail_closed: claimFailClosed,
    };

    if (!readinessFailClosed || !claimFailClosed) {
      process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
      return 1;
    }
  }

  process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);

  if (readinessRes.status !== 200 || !readinessRes.json?.ok) {
    return 1;
  }
  return 0;
}

async function runExecute(opts) {
  const workerToken = (process.env.NEXUS_WORKER_TOKEN || "").trim();
  if (!workerToken) {
    process.stderr.write("missing_required_env:NEXUS_WORKER_TOKEN\n");
    return 2;
  }

  const claimRes = await fetchJsonOrText(`${opts.baseUrl}/api/worker/claim`, {
    method: "POST",
    headers: buildHeaders({ bearerToken: workerToken, contentTypeJson: true }),
    body: JSON.stringify({
      workerId: opts.workerId,
      leaseSeconds: opts.leaseSeconds,
      orgId: opts.orgId,
    }),
  });

  if (claimRes.isSsoRedirect || claimRes.status < 200 || claimRes.status >= 300) {
    process.stderr.write(
      `claim_failed:status=${claimRes.status}:sso_redirect=${claimRes.isSsoRedirect}\n`
    );
    return 1;
  }

  const claimData = claimRes.json ?? {};
  const workflowId =
    claimData.workflow_id ??
    claimData.workflowId ??
    claimData.id ??
    claimData.workflow?.id ??
    null;

  if (!workflowId) {
    process.stdout.write(
      `${JSON.stringify({ ok: true, status: "no_authorized_workflow", worker_id: opts.workerId }, null, 2)}\n`
    );
    return 0;
  }

  const stepKey = "dry_run_smoke_step";
  const capabilityId = "nexus.smoke.check";
  const payload = {
    worker_id: opts.workerId,
    org_id: opts.orgId,
    workflow_id: workflowId,
    dry_run: true,
  };
  const artifactSha256 = sha256Hex(JSON.stringify(payload));

  const runningEvent = await fetchJsonOrText(`${opts.baseUrl}/api/worker/events`, {
    method: "POST",
    headers: buildHeaders({ bearerToken: workerToken, contentTypeJson: true }),
    body: JSON.stringify({
      workflowId,
      workerId: opts.workerId,
      stepIndex: 0,
      stepKey,
      capabilityId,
      state: "Running",
      providerModelUsed: null,
      costUsd: 0,
      inputPayload: payload,
      outputPayload: null,
      artifactKind: null,
      artifactSha256: null,
    }),
  });

  if (runningEvent.isSsoRedirect || runningEvent.status < 200 || runningEvent.status >= 300) {
    process.stderr.write(`event_running_failed:status=${runningEvent.status}\n`);
    return 1;
  }

  const completedEvent = await fetchJsonOrText(`${opts.baseUrl}/api/worker/events`, {
    method: "POST",
    headers: buildHeaders({ bearerToken: workerToken, contentTypeJson: true }),
    body: JSON.stringify({
      workflowId,
      workerId: opts.workerId,
      stepIndex: 0,
      stepKey,
      capabilityId,
      state: "Completed",
      providerModelUsed: null,
      costUsd: 0,
      inputPayload: payload,
      outputPayload: { ok: true, verified: true },
      artifactKind: "verification_bundle",
      artifactSha256,
    }),
  });

  if (completedEvent.isSsoRedirect || completedEvent.status < 200 || completedEvent.status >= 300) {
    process.stderr.write(`event_completed_failed:status=${completedEvent.status}\n`);
    return 1;
  }

  const completeRes = await fetchJsonOrText(`${opts.baseUrl}/api/worker/complete`, {
    method: "POST",
    headers: buildHeaders({ bearerToken: workerToken, contentTypeJson: true }),
    body: JSON.stringify({
      workflowId,
      workerId: opts.workerId,
      targetState: "Verifying",
      errorCode: null,
      errorMessage: null,
    }),
  });

  if (completeRes.isSsoRedirect || completeRes.status < 200 || completeRes.status >= 300) {
    process.stderr.write(`complete_failed:status=${completeRes.status}\n`);
    return 1;
  }

  process.stdout.write(
    `${JSON.stringify(
      {
        ok: true,
        status: "smoke_completed",
        workflow_id: workflowId,
        target_state: "Verifying",
        artifact_sha256: artifactSha256,
      },
      null,
      2
    )}\n`
  );
  return 0;
}

async function main() {
  const parsed = parseArgs(process.argv.slice(2));
  if (parsed.error) {
    process.stderr.write(`cli_error:${parsed.error}\n`);
    process.exitCode = 2;
    return;
  }

  const { opts } = parsed;
  if (opts.help) {
    printHelp();
    process.exitCode = 0;
    return;
  }

  try {
    const code = opts.mode === "execute" ? await runExecute(opts) : await runDryRun(opts);
    process.exitCode = code;
  } catch (err) {
    const code = err instanceof Error ? err.name : "network_error";
    process.stderr.write(`worker_dry_run_error:${code}\n`);
    process.exitCode = 1;
  }
}

await main();
