import { NextRequest, NextResponse } from "next/server";
import { auth } from "../../../../../auth";
import { accountApiConfigured, sayRequestSent, AccountApiError } from "../../../../../lib/account-api";

// Say on a request's record that you sent it to the party it is asked of, who
// is not on Minerval (src/services/request-addressee.ts). Your own statement,
// under your account's name; nobody checks it.
export async function POST(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const session = await auth();
  if (!session?.externalId) {
    return NextResponse.json({ error: "Sign in to say you sent it.", code: "SIGN_IN" }, { status: 401 });
  }
  if (!accountApiConfigured()) {
    return NextResponse.json({ error: "This deployment is not connected to a Minerval API." }, { status: 503 });
  }
  const body = (await request.json().catch(() => ({}))) as { channel?: unknown };
  if (typeof body.channel !== "string") {
    return NextResponse.json({ error: "Say how you sent it." }, { status: 400 });
  }
  try {
    return NextResponse.json(await sayRequestSent(session.externalId, id, body.channel));
  } catch (err) {
    if (err instanceof AccountApiError) {
      return NextResponse.json({ error: err.message, code: err.code }, { status: err.status });
    }
    console.error("[minerval] saying a request was sent failed:", err);
    return NextResponse.json({ error: "That did not go through; please try again." }, { status: 502 });
  }
}
