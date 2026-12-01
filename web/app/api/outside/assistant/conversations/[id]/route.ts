import { fetchPublicAssistantConversation } from "../../../../../../lib/outside-api";
import { relay } from "../../relay";

export async function GET(_request: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  return relay((who) => fetchPublicAssistantConversation(who, id));
}
