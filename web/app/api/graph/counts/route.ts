import { NextResponse } from "next/server";
import { auth } from "../../../../auth";
import { accountApiConfigured } from "../../../../lib/account-api";
import { fetchGraphGate, listMyGraphs } from "../../../../lib/your-graph";
import type { WorkCounts } from "../../../../lib/work-counts";

// What the sidebar of a signed-in person on the public site shows beside
// "Review" (components/work/GraphShell.tsx): how many wordings and views wait at
// the gates of the graphs they administer, on their decision or in their waiting
// time. Read after the page has drawn, so no page waits on it.
export const dynamic = "force-dynamic";

const WAITS = new Set(["waiting_on_you", "referred_to_you", "waiting_to_go"]);
// A view goes whole or not at all, so one the Redactor took a passage from waits on a person too.
const VIEW_WAITS = new Set([...WAITS, "passages_removed"]);

export async function GET() {
  const session = await auth();
  const empty: WorkCounts = { deployment: null, inbox: 0, review: 0, public_requests: 0, replies: 0, health: null, connections: null };
  if (!session?.externalId || !accountApiConfigured()) return NextResponse.json(empty, { status: session?.externalId ? 200 : 401 });
  const externalId = session.externalId;
  const graphs = await listMyGraphs(externalId).catch(() => []);
  const gates = await Promise.all(graphs.filter((g) => g.you_administer).map((g) => fetchGraphGate(externalId, g.id).catch(() => null)));
  const review = gates.reduce((n, gate) => n + (gate ? gate.proposals.filter((p) => WAITS.has(p.standing)).length + (gate.views ?? []).filter((v) => v.releasing && VIEW_WAITS.has(v.standing)).length : 0), 0);
  return NextResponse.json({ ...empty, review } satisfies WorkCounts);
}
