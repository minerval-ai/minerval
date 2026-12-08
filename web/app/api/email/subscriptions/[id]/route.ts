import { NextRequest } from "next/server";
import { setEmailFollowCadence, stopEmailFollow } from "../../../../../lib/account-api";
import { asSignedIn } from "../../../../../lib/correspondent-proxy";

// Change how often one email follow is sent, or end it (#1281).
export async function PATCH(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const body = (await request.json().catch(() => ({}))) as { cadence?: unknown };
  const cadence = body.cadence === "weekly" ? "weekly" : "each";
  return asSignedIn("change an email follow", (who) => setEmailFollowCadence(who, id, cadence));
}

export async function DELETE(_request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  return asSignedIn("stop an email follow", (who) => stopEmailFollow(who, id));
}
