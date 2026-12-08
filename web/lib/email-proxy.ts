import "server-only";
import { NextResponse } from "next/server";
import { accountApiConfigured, AccountApiError } from "./account-api";

// The routes under app/api/email and app/api/correspondents/[id]/email
// (#1281): following by email works signed in or out, and its links work
// with nobody signed in, so these pass the act on as whoever is there.
export async function relay(what: string, act: () => Promise<unknown>): Promise<NextResponse> {
  if (!accountApiConfigured()) {
    return NextResponse.json({ error: "This deployment is not connected to a Minerval API." }, { status: 503 });
  }
  try {
    return NextResponse.json(await act());
  } catch (err) {
    if (err instanceof AccountApiError) {
      return NextResponse.json({ error: err.message, code: err.code }, { status: err.status });
    }
    console.error(`[minerval] ${what} failed:`, err);
    return NextResponse.json({ error: "That did not go through; please try again." }, { status: 502 });
  }
}
