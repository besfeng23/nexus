import { NextResponse } from "next/server";
import { fetchNexusOverview } from "@/lib/nexus-db";

export const dynamic = "force-dynamic";
export const revalidate = 0;

export async function GET() {
  const overview = await fetchNexusOverview();
  return NextResponse.json(overview, {
    status: overview.configured && !overview.error ? 200 : 503,
    headers: {
      "Cache-Control": "no-store, max-age=0",
    },
  });
}
