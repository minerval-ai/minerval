import { NextRequest, NextResponse } from "next/server";
import { fetchContributionProgress, fetchContributionStatus } from "../../../../lib/api";

// Where a contribution stands, for the propose form to poll after submitting
// (so an accepted proposal links straight to the node it became). Public:
// contributions and their reviews are public records.
//
// With ?progress=1, the whole record with its progress: the stage, what the
// Contribution Reviewer's run and then the Steward's are doing, and the card
// of the node it became. The Assistant's card for a contribution it made
// polls this to show the work as it happens (app/ask/WorkProgress.tsx).

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  const { id } = await params;
  const status = request.nextUrl.searchParams.get("progress")
    ? await fetchContributionProgress(id)
    : await fetchContributionStatus(id);
  if (!status) {
    return NextResponse.json({ error: "Not found." }, { status: 404 });
  }
  return NextResponse.json(status, {
    headers: { "Cache-Control": "no-store" },
  });
}
