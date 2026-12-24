import { NextResponse } from "next/server";
import { fetchNexusOverview } from "@/lib/nexus-db";
import { getOwnerSessionFromRequest } from "@/lib/owner-auth";

export const dynamic = "force-dynamic";
export const revalidate = 0;

export async function GET() {
  const auth = await getOwnerSessionFromRequest();
  if (!auth.ok) {
    return NextResponse.json(
      { ok: false, error: auth.message, reason: auth.reason },
      {
        status: auth.status,
        headers: { "Cache-Control": "no-store, max-age=0" },
      }
    );
  }

  const overview = await fetchNexusOverview();
  return NextResponse.json(overview, {
    status: overview.configured && !overview.error ? 200 : 503,
    headers: {
      "Cache-Control": "no-store, max-age=0",
    },
  });
}
