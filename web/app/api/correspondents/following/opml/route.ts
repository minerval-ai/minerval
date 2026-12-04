import { NextResponse } from "next/server";
import { auth } from "../../../../../auth";
import { accountApiConfigured, followsOpml } from "../../../../../lib/account-api";

// The person's follows as OPML, to import into a feed reader (#1281).
export async function GET() {
  const session = await auth();
  if (!session?.externalId) return new NextResponse("Sign in to download your follows.", { status: 401 });
  if (!accountApiConfigured()) return new NextResponse("Not connected to a Minerval API.", { status: 503 });
  try {
    return new NextResponse(await followsOpml(session.externalId), {
      headers: {
        "content-type": "text/x-opml; charset=utf-8",
        "content-disposition": 'attachment; filename="minerval-correspondents.opml"',
      },
    });
  } catch {
    return new NextResponse("That did not go through; please try again.", { status: 502 });
  }
}
