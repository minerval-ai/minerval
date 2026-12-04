import "server-only";
import { NextResponse } from "next/server";
import { auth } from "../auth";
import { accountApiConfigured, AccountApiError } from "./account-api";

// The routes under app/api/correspondents and app/api/correspondent-updates
// (#1281): each is the signed-in person's own act, passed to the API as them.
export async function asSignedIn(
  signInTo: string,
  act: (externalId: string) => Promise<unknown>
): Promise<NextResponse> {
  const session = await auth();
  if (!session?.externalId) {
    return NextResponse.json({ error: `Sign in to ${signInTo}.`, code: "SIGN_IN" }, { status: 401 });
  }
  if (!accountApiConfigured()) {
    return NextResponse.json({ error: "This deployment is not connected to a Minerval API." }, { status: 503 });
  }
  try {
    return NextResponse.json(await act(session.externalId));
  } catch (err) {
    if (err instanceof AccountApiError) {
      return NextResponse.json({ error: err.message, code: err.code }, { status: err.status });
    }
    console.error(`[minerval] ${signInTo} failed:`, err);
    return NextResponse.json({ error: "That did not go through; please try again." }, { status: 502 });
  }
}
