import { NextRequest } from "next/server";
import { followCorrespondent, unfollowCorrespondent } from "../../../../../lib/account-api";
import { asSignedIn } from "../../../../../lib/correspondent-proxy";

// Follow a correspondent, or pause or resume a follow (#1281).
export async function PUT(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const body = (await request.json().catch(() => ({}))) as { paused?: unknown };
  const paused = typeof body.paused === "boolean" ? body.paused : undefined;
  return asSignedIn("follow on your account", (who) =>
    followCorrespondent(who, id, paused === undefined ? {} : { paused })
  );
}

export async function DELETE(_request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  return asSignedIn("unfollow", (who) => unfollowCorrespondent(who, id));
}
