import { NextRequest } from "next/server";
import { unsubscribeEmailFollow } from "../../../../../lib/account-api";
import { relay } from "../../../../../lib/email-proxy";

// The unsubscribe link's button posts here (#1281): nobody need be signed in.
export async function POST(request: NextRequest, { params }: { params: Promise<{ token: string }> }) {
  const { token } = await params;
  const scope = request.nextUrl.searchParams.get("scope") === "weekly" ? "weekly" : "one";
  return relay("unsubscribing", () => unsubscribeEmailFollow(token, scope));
}
