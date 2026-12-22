import { NextResponse } from "next/server";
import { auth } from "../../../../auth";
import { accountApiConfigured } from "../../../../lib/account-api";
import { fetchGateQueue } from "../../../../lib/inside-api";
import { listMyGraphs } from "../../../../lib/your-graph";
import type { WorkCounts } from "../../../../lib/work-counts";

// What the sidebar of a signed-in person on the public site shows beside
// "Review" (components/work/GraphShell.tsx): how many items wait on their
// decision at the gates of the graphs they administer, as Review (/gate)
// lists them. Read after the page has drawn, so no page waits on it.
export const dynamic = "force-dynamic";

export async function GET() {
  const session = await auth();
  const empty: WorkCounts = { deployment: null, inbox: 0, review: 0, public_requests: 0, replies: 0, health: null, connections: null };
  if (!session?.externalId || !accountApiConfigured()) return NextResponse.json(empty, { status: session?.externalId ? 200 : 401 });
  const externalId = session.externalId;
  const graphs = await listMyGraphs(externalId).catch(() => []);
  if (!graphs.some((g) => g.you_administer)) return NextResponse.json(empty);
  const queue = await fetchGateQueue(externalId).catch(() => null);
  const review = queue ? new Set(queue.items.map((i) => i.item_id)).size : 0;
  return NextResponse.json({ ...empty, review } satisfies WorkCounts);
}
