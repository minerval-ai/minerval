import { NextRequest, NextResponse } from "next/server";
import { auth } from "../../../../auth";
import { accountApiConfigured, accountFetchRaw, pathSegment } from "../../../../lib/account-api";

// A private graph as a file (the API's GET /private-graphs/:graph_id/export;
// docs/private-graphs.md, "Taking a graph elsewhere"). The API writes it a
// line at a time from one snapshot, and it is passed on as it arrives, so
// neither side holds the graph in memory. The API decides who may have it:
// the graph's administrators.

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(request: NextRequest) {
  const session = await auth();
  if (!session?.externalId) {
    return NextResponse.json({ error: "Sign in to export your graph." }, { status: 401 });
  }
  if (!accountApiConfigured()) {
    return NextResponse.json({ error: "This deployment is not connected to a Minerval API." }, { status: 503 });
  }
  const graph = request.nextUrl.searchParams.get("graph");
  if (!graph) return NextResponse.json({ error: "Name the graph to export." }, { status: 400 });
  const res = await accountFetchRaw(`/private-graphs/${pathSegment(graph)}/export`, session.externalId);
  if (!res.ok || !res.body) {
    const body = (await res.json().catch(() => null)) as { error?: string } | null;
    return NextResponse.json({ error: body?.error ?? "The graph could not be exported." }, { status: res.status === 200 ? 502 : res.status });
  }
  return new Response(res.body, {
    headers: {
      "content-type": res.headers.get("content-type") ?? "application/x-ndjson; charset=utf-8",
      "content-disposition": res.headers.get("content-disposition") ?? 'attachment; filename="minerval-graph.ndjson"',
      "cache-control": "no-store",
    },
  });
}
