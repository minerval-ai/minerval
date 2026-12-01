import { NextRequest, NextResponse } from "next/server";
import { pressPublicAssistantCard } from "../../../../../../../../lib/outside-api";
import { relay } from "../../../../relay";

export const maxDuration = 120;

export async function POST(request: NextRequest, { params }: { params: Promise<{ id: string; actionId: string }> }) {
  const { id, actionId } = await params;
  const body = (await request.json().catch(() => ({}))) as { decision?: unknown };
  if (body.decision !== "run" && body.decision !== "decline") {
    return NextResponse.json({ error: "Say whether to run it or decline it." }, { status: 400 });
  }
  const decision = body.decision;
  return relay((who) => pressPublicAssistantCard(who, id, actionId, decision));
}
