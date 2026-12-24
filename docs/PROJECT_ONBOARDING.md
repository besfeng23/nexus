# Nexus — 4th-Project Onboarding Checklist

Template: `templates/project-onboarding.json` (Phase 8 readiness gate item #5).
Scope: zero AWS, zero new npm packages, no secrets in repo files. Candidates: `plp`, `barangayos`.

Do not start until readiness gate items 1–4 pass (Fixes A/B/C live, outbox migration + ACLs verified, one fresh post-fix run with guardrail telemetry + clean outbox row, pandoras-box PR #1098 merged).

## 1. Create the project
- [ ] Copy the template and replace every `<placeholder>`.
- [ ] Set a unique lowercase `project.project_key` (never reuse an existing key).
- [ ] Keep `zero_aws: true` and `metadata.forbid_aws_connectors: true`.
- [ ] Insert the row into `nexus.projects` idempotently (`ON CONFLICT (project_key) DO NOTHING`), following `sql/014`.

## 2. Assign exactly one project chief
- [ ] Create one `nexus.project_chiefs` row (`chief_<project_key>`) scoped to this project only.
- [ ] Confirm the project has exactly one active chief; keep `max_plan_risk` at the lowest needed level.

## 3. Apply runtime policies
- [ ] Insert one `nexus.project_runtime_policies` row with a conservative `daily_spend_cap_usd` (template `max_daily_spend_usd`) and a non-empty `allowed_providers` list.
- [ ] Check the org-wide ceilings in `nexus.runtime_controls` (`max_daily_spend_usd`, `max_workflow_spend_usd`, `max_step_retries`); the stricter limit wins.
- [ ] Any spend above the template defaults needs owner approval first.

## 4. Write the deterministic guardrail module
- [ ] Add `apps/command-web/src/lib/<project_key>-guardrails.mjs`, scoped strictly to this `project_key`, block mode, deterministic (no network, no model calls).
- [ ] Define `policy_key` and `rules`; block raw client PII (`no_raw_client_pii: true`) and any AWS reference (`zero_aws: true`).
- [ ] Wire it in `worker-tick` so the run records `<project_key>_guardrail_ai_step_0` / `nexus.guardrail.<project_key>_check`, a non-null `output_payload.guardrail`, and includes the guardrail result in `proofSha`.
- [ ] Add focused tests for pass, block, and cross-project isolation.

## 5. Stage one pilot draft
- [ ] Write the low-risk pilot `plan_body` to a JSON file.
- [ ] Run `node scripts/stage-plan.mjs --dry-run --file <pilot-plan.json> --sql` and record the canonical `plan_hash` (64 lowercase hex).
- [ ] Stage exactly one workflow with that explicit `plan_hash` via `nexus.create_workflow_with_plan`; confirm it lands in `AwaitingApproval`.
- [ ] Confirm the Approval Inbox shows the same hash (no mismatch warning).

## 6. AAL2 approval
- [ ] The owner reviews the draft and approves it with an AAL2 (MFA) owner session. No auto-approval.

## 7. Post-run verification
- [ ] The guardrail step has non-null `output_payload.guardrail` and the expected `step_key` / `capability_id`.
- [ ] `nexus.memory_evidence_outbox` has one sanitized `pending` row for the workflow: zero raw prompts, zero client PII, zero secrets.
- [ ] Micro-dollar reconciliation: workflow spend equals the sum of its ledger entries and matches `daily_cost_rollups`.
- [ ] `GET /api/worker/health` shows the fleet healthy and no new warnings.

## Validation
`node scripts/phase8-verify.mjs` checks this template (valid JSON, required fields, `zero_aws === true`, single chief, non-empty `allowed_providers`, no secrets or AWS keys) and that this document exists and references `scripts/stage-plan.mjs`.
