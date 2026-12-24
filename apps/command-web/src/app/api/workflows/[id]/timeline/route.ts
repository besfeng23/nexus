import { NextRequest, NextResponse } from "next/server";
import { getOwnerSessionFromRequest } from "@/lib/owner-auth";
import { fetchAuditTimeline, fetchWorkflowCostSummary } from "@/lib/nexus-db";

export const dynamic = "force-dynamic";
export const revalidate = 0;
export const runtime = "nodejs";

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export async function GET(
  _req: NextRequest,
  context: { params: Promise<{ id: string }> }
) {
  const { id } = await context.params;
  if (!UUID_RE.test(id)) {
    return NextResponse.json(
      { ok: false, error: "invalid_workflow_id" },
      { status: 400, headers: { "Cache-Control": "no-store, max-age=0" } }
    );
  }

  const auth = await getOwnerSessionFromRequest();
  if (!auth.ok) {
    return NextResponse.json(
      { ok: false, error: auth.message || "unauthorized" },
      {
        status: auth.status === 403 ? 403 : 401,
        headers: { "Cache-Control": "no-store, max-age=0" },
      }
    );
  }

  try {
    const [timeline, costSummary] = await Promise.all([
      fetchAuditTimeline(id),
      fetchWorkflowCostSummary(id),
    ]);

    return NextResponse.json(
      {
        ok: true,
        workflow_id: id,
        cost_summary: costSummary,
        timeline,
      },
      { status: 200, headers: { "Cache-Control": "no-store, max-age=0" } }
    );
  } catch {
    return NextResponse.json(
      { ok: false, error: "timeline_fetch_failed" },
      { status: 500, headers: { "Cache-Control": "no-store, max-age=0" } }
    );
  }
}
