import { NextRequest, NextResponse } from "next/server";
import { auth } from "../../../../auth";
import { followCorrespondent, listFollowedCorrespondents } from "../../../../lib/account-api";
import { asSignedIn } from "../../../../lib/correspondent-proxy";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// What the signed-in person follows. Signed out, the answer is that there is
// no account, and the page keeps follows in the browser instead.
export async function GET() {
  const session = await auth();
  if (!session?.externalId) return NextResponse.json({ signed_in: false, following: [] });
  return asSignedIn("see what you follow", async (who) => ({
    signed_in: true,
    following: await listFollowedCorrespondents(who),
  }));
}

// Signing in takes over the follows kept in this browser (#1281): each is
// followed on the account, and one that no longer exists is passed over.
export async function POST(request: NextRequest) {
  const body = (await request.json().catch(() => ({}))) as { ids?: unknown };
  const ids = Array.isArray(body.ids) ? body.ids.filter((x): x is string => typeof x === "string" && UUID_RE.test(x)) : [];
  return asSignedIn("keep your follows", async (who) => {
    const taken: string[] = [];
    for (const id of ids.slice(0, 200)) {
      try {
        await followCorrespondent(who, id);
        taken.push(id);
      } catch {
        // gone, or not readable here: nothing to keep
      }
    }
    return { taken };
  });
}
