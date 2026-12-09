import { NextRequest } from "next/server";
import { confirmEmailFollow } from "../../../../../lib/account-api";
import { relay } from "../../../../../lib/email-proxy";

// The confirmation link's button posts here (#1281): nobody need be signed in.
export async function POST(_request: NextRequest, { params }: { params: Promise<{ token: string }> }) {
  const { token } = await params;
  return relay("confirming an email follow", () => confirmEmailFollow(token));
}
