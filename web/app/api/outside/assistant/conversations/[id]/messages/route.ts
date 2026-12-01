import { NextRequest } from "next/server";
import { sayToPublicAssistant } from "../../../../../../../lib/outside-api";
import { EMPTY, messageOf, relay } from "../../../relay";

export const maxDuration = 60;

export async function POST(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const message = await messageOf(request);
  if (!message) return EMPTY();
  return relay((who) => sayToPublicAssistant(who, id, message));
}
