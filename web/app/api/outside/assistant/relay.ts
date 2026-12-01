import "server-only";
import { NextResponse } from "next/server";
import { auth } from "../../../../auth";
import { AccountApiError, accountApiConfigured } from "../../../../lib/account-api";

// The browser's way to the organisation's conversations with the public
// graph's Assistant (docs/outward-acts.md, "Asking the public Assistant").
// Each call names the signed-in person; the API decides whether they may act
// on the public graph and sends what they wrote there.
export async function relay<T>(call: (externalId: string) => Promise<T>): Promise<NextResponse> {
  const session = await auth();
  if (!session?.externalId) {
    return NextResponse.json({ error: "Sign in to talk to the public graph's Assistant.", code: "SIGN_IN" }, { status: 401 });
  }
  if (!accountApiConfigured()) {
    return NextResponse.json({ error: "This deployment is not connected to a Minerval API." }, { status: 503 });
  }
  try {
    return NextResponse.json(await call(session.externalId));
  } catch (err) {
    if (err instanceof AccountApiError) {
      return NextResponse.json({ error: err.message, code: err.code }, { status: err.status });
    }
    console.error("[minerval] public Assistant call failed:", err);
    return NextResponse.json({ error: "The public graph could not be reached. Nothing was sent." }, { status: 502 });
  }
}

export async function messageOf(request: Request): Promise<string | null> {
  const body = (await request.json().catch(() => ({}))) as { message?: unknown };
  return typeof body.message === "string" && body.message.trim() ? body.message.trim() : null;
}

export const EMPTY = () => NextResponse.json({ error: "The message is empty." }, { status: 400 });
