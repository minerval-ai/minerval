import { NextRequest, NextResponse } from "next/server";
import { auth } from "../../../../auth";
import {
  accountApiConfigured,
  cancelAssessmentOrder,
  getAssessmentOrderProgress,
  AccountApiError,
} from "../../../../lib/account-api";

// One of the reader's orders with its progress: the node's card and what the
// Steward's run is doing. The Assistant's card for an order it placed polls
// this to show the pass as it happens (app/ask/WorkProgress.tsx).
export async function GET(
  _request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params;
  const session = await auth();
  if (!session?.externalId) {
    return NextResponse.json({ error: "Not signed in." }, { status: 401 });
  }
  if (!accountApiConfigured()) {
    return NextResponse.json(
      { error: "This deployment is not connected to a Minerval API." },
      { status: 503 }
    );
  }
  try {
    const result = await getAssessmentOrderProgress(session.externalId, id);
    return NextResponse.json(result, { headers: { "Cache-Control": "no-store" } });
  } catch (err) {
    if (err instanceof AccountApiError) {
      return NextResponse.json({ error: err.message, code: err.code }, { status: err.status });
    }
    return NextResponse.json({ error: "Could not read the order." }, { status: 502 });
  }
}

// Cancel a pending assessment order (free — pending orders are uncharged).
export async function DELETE(
  _request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params;
  const session = await auth();
  if (!session?.externalId) {
    return NextResponse.json({ error: "Not signed in." }, { status: 401 });
  }
  if (!accountApiConfigured()) {
    return NextResponse.json(
      { error: "This deployment is not connected to a Minerval API." },
      { status: 503 }
    );
  }
  try {
    const result = await cancelAssessmentOrder(session.externalId, id);
    return NextResponse.json(result);
  } catch (err) {
    if (err instanceof AccountApiError) {
      return NextResponse.json(
        { error: err.message, code: err.code },
        { status: err.status }
      );
    }
    return NextResponse.json(
      { error: "Cancellation failed. Please try again." },
      { status: 502 }
    );
  }
}
