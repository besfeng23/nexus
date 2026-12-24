import { NextRequest, NextResponse } from "next/server";
import {
  fetchNexusOverview,
  fetchProjectDashboardSummary,
  fetchProjectRuntimePolicies,
  fetchWorkerAlerts,
} from "@/lib/nexus-db";
import { getOwnerSessionFromRequest } from "@/lib/owner-auth";
import { validateProjectFilterKey } from "@/lib/project-filter.mjs";

export const dynamic = "force-dynamic";
export const revalidate = 0;

const NO_STORE = { "Cache-Control": "no-store, max-age=0" };

export async function GET(req: NextRequest) {
  const auth = await getOwnerSessionFromRequest();
  if (!auth.ok) {
    return NextResponse.json(
      { ok: false, error: auth.message, reason: auth.reason },
      { status: auth.status, headers: NO_STORE }
    );
  }

  const rawProject = req.nextUrl.searchParams.get("project");
  const validation = validateProjectFilterKey(rawProject);
  if (!validation.ok) {
    return NextResponse.json(
      { ok: false, error: validation.error },
      { status: 400, headers: NO_STORE }
    );
  }

  const projectKey = validation.projectKey;
  const [overview, summary, alerts, policies] = await Promise.all([
    fetchNexusOverview(),
    fetchProjectDashboardSummary(projectKey).catch(() => null),
    fetchWorkerAlerts(900).catch(() => []),
    fetchProjectRuntimePolicies(projectKey).catch(() => []),
  ]);

  let filteredOverview = overview;
  if (projectKey && overview.configured && !overview.error) {
    const targetProject = overview.projects.find((p) => p.project_key === projectKey);
    if (!targetProject) {
      return NextResponse.json(
        { ok: false, error: "unknown_project_key" },
        { status: 400, headers: NO_STORE }
      );
    }
    const wfIds = new Set(
      overview.workflows
        .filter((w) => w.project_id === targetProject.id)
        .map((w) => w.id)
    );
    const filteredWorkflows = overview.workflows.filter(
      (w) => w.project_id === targetProject.id
    );
    const filteredPending = overview.pendingPlans.filter(
      (p) => p.project_key === projectKey
    );
    filteredOverview = {
      ...overview,
      workflows: filteredWorkflows,
      pendingPlans: filteredPending,
      workflowSteps: overview.workflowSteps.filter((s) => wfIds.has(s.workflow_id)),
      evidenceArtifacts: overview.evidenceArtifacts.filter((a) =>
        wfIds.has(a.workflow_id)
      ),
      counts: {
        ...overview.counts,
        workflows: filteredWorkflows.length,
        pendingApprovals: filteredPending.length,
      },
    };
  }

  return NextResponse.json(
    {
      ...filteredOverview,
      project_filter: projectKey ?? "all",
      summary,
      dashboard_summary: summary,
      alerts,
      policies,
    },
    {
      status: overview.configured && !overview.error ? 200 : 503,
      headers: NO_STORE,
    }
  );
}
