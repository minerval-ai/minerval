import { stopPublicAssistant } from "../../../../../../../lib/outside-api";
import { relay } from "../../../relay";

export async function POST(_request: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  return relay((who) => stopPublicAssistant(who, id));
}
