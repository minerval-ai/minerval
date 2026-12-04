import { NextRequest } from "next/server";
import { saveOutput } from "../../../../../lib/account-api";
import { asSignedIn } from "../../../../../lib/correspondent-proxy";

// Save an output to read later, or take it off the list (#1281).
export async function PUT(_request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  return asSignedIn("save it", (who) => saveOutput(who, id, true));
}

export async function DELETE(_request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  return asSignedIn("save it", (who) => saveOutput(who, id, false));
}
