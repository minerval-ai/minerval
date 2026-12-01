import { NextRequest } from "next/server";
import { fetchPublicAssistantConversations, openPublicAssistant } from "../../../../../lib/outside-api";
import { EMPTY, messageOf, relay } from "../relay";

export const maxDuration = 60;

export async function GET() {
  return relay((who) => fetchPublicAssistantConversations(who));
}

export async function POST(request: NextRequest) {
  const message = await messageOf(request);
  if (!message) return EMPTY();
  return relay((who) => openPublicAssistant(who, message));
}
