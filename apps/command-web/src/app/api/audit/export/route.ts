import { NextRequest, NextResponse } from "next/server";
import { getOwnerSessionFromRequest } from "@/lib/owner-auth";
import { validateProjectFilterKey } from "@/lib/project-filter.mjs";
import { exportProjectAuditBundle } from "@/lib/nexus-db";
import { buildCsv } from "@/lib/csv-safe.mjs";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const revalidate = 0;

const NO_STORE = { "Cache-Control": "no-store, max-age=0" };
const INT_RE = /^\d+$/;

export async function GET(req: NextRequest): Promise<NextResponse> {
  const auth = await getOwnerSessionFromRequest();
  if (!auth.ok) {
    return NextResponse.json(
      { ok: false, error: auth.reason, message: auth.message },
      { status: auth.status, headers: NO_STORE }
    );
  }

  const rawProject = req.nextUrl.searchParams.get("project");
  const projectCheck = validateProjectFilterKey(rawProject);
  if (!projectCheck.ok) {
    return NextResponse.json(
      { ok: false, error: projectCheck.error },
      { status: 400, headers: NO_STORE }
    );
  }

  const rawFormat = (req.nextUrl.searchParams.get("format") ?? "json").trim().toLowerCase();
  if (rawFormat !== "json" && rawFormat !== "csv") {
    return NextResponse.json(
      { ok: false, error: "invalid_format" },
      { status: 400, headers: NO_STORE }
    );
  }

  const rawDays = req.nextUrl.searchParams.get("days");
  let days = 30;
  if (rawDays !== null && rawDays.trim() !== "") {
    if (!INT_RE.test(rawDays.trim())) {
      return NextResponse.json(
        { ok: false, error: "invalid_days" },
        { status: 400, headers: NO_STORE }
      );
    }
    days = Number.parseInt(rawDays.trim(), 10);
    if (!Number.isInteger(days) || days < 1 || days > 90) {
      return NextResponse.json(
        { ok: false, error: "invalid_days" },
        { status: 400, headers: NO_STORE }
      );
    }
  }

  const rawLimit = req.nextUrl.searchParams.get("limit");
  let limit = 200;
  if (rawLimit !== null && rawLimit.trim() !== "") {
    if (!INT_RE.test(rawLimit.trim())) {
      return NextResponse.json(
        { ok: false, error: "invalid_limit" },
        { status: 400, headers: NO_STORE }
      );
    }
    limit = Number.parseInt(rawLimit.trim(), 10);
    if (!Number.isInteger(limit) || limit < 1 || limit > 500) {
      return NextResponse.json(
        { ok: false, error: "invalid_limit" },
        { status: 400, headers: NO_STORE }
      );
    }
  }

  try {
    const bundle = await exportProjectAuditBundle({
      projectKey: projectCheck.projectKey,
      days,
      limit,
    });

    const scope = projectCheck.projectKey ?? "all";
    const dateStamp = new Date().toISOString().slice(0, 10);

    if (rawFormat === "csv") {
      const headers = [
        "record_type",
        "project_key",
        "id",
        "workflow_id",
        "title_or_key",
        "state_or_status",
        "actor_or_provider",
        "model",
        "cost_usd",
        "reason",
        "created_at",
      ];
      const rows: unknown[][] = [];

      for (const wf of bundle.workflows ?? []) {
        rows.push([
          "workflow",
          wf.project_key,
          wf.id,
          wf.id,
          wf.title,
          wf.state,
          wf.requested_by,
          "",
          wf.spend_usd ?? 0,
          wf.dead_letter_reason ?? "",
          wf.created_at,
        ]);
      }

      for (const step of bundle.workflow_steps ?? []) {
        rows.push([
          "workflow_step",
          step.project_key,
          step.id,
          step.workflow_id,
          step.step_key,
          step.state,
          step.capability_id,
          step.provider_model_used ?? "",
          step.cost_usd ?? 0,
          "",
          step.created_at,
        ]);
      }

      for (const call of bundle.ai_calls ?? []) {
        rows.push([
          "ai_call",
          call.project_key,
          call.id,
          call.workflow_id,
          call.tier,
          call.status,
          call.provider_key,
          call.model_id,
          call.cost_usd ?? 0,
          call.failover_reason ?? "",
          call.created_at,
        ]);
      }

      const csv = buildCsv(headers, rows);
      return new NextResponse(csv, {
        status: 200,
        headers: {
          "Content-Type": "text/csv; charset=utf-8",
          "Content-Disposition": `attachment; filename="nexus-audit-${scope}-${dateStamp}.csv"`,
          ...NO_STORE,
        },
      });
    }

    return NextResponse.json(bundle, {
      status: 200,
      headers: {
        "Content-Disposition": `attachment; filename="nexus-audit-${scope}-${dateStamp}.json"`,
        ...NO_STORE,
      },
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : "audit_export_failed";
    if (msg.includes("UNKNOWN_PROJECT_KEY") || msg.includes("INVALID_")) {
      return NextResponse.json(
        { ok: false, error: "invalid_export_parameters" },
        { status: 400, headers: NO_STORE }
      );
    }
    return NextResponse.json(
      { ok: false, error: "audit_export_failed" },
      { status: 500, headers: NO_STORE }
    );
  }
}
