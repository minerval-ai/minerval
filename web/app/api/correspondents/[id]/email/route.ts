import { NextRequest } from "next/server";
import { auth } from "../../../../../auth";
import { followByEmail } from "../../../../../lib/account-api";
import { relay } from "../../../../../lib/email-proxy";

// Follow a correspondent by email (#1281). Signed in, the account's verified
// address is used; signed out, the address given, which must be confirmed.
export async function POST(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const body = (await request.json().catch(() => ({}))) as { cadence?: unknown; address?: unknown };
  const cadence = body.cadence === "weekly" ? "weekly" : "each";
  const address = typeof body.address === "string" && body.address.trim() ? body.address.trim() : undefined;
  const session = await auth();
  return relay("following by email", () =>
    followByEmail(session?.externalId ?? null, id, { cadence, ...(address ? { address } : {}) })
  );
}
