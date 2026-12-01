import type { Metadata } from "next";
import { notFound, redirect } from "next/navigation";
import { auth } from "../../../../auth";
import { AccountApiError, accountApiConfigured } from "../../../../lib/account-api";
import { membersOnly } from "../../../../lib/members";
import { fetchConnection, fetchPublicAssistantConversation } from "../../../../lib/outside-api";
import { PublicAssistantConversation, type PublicConvo } from "../../PublicAssistantConversation";

export const metadata: Metadata = { title: "Ask the public graph · Minerval" };
export const dynamic = "force-dynamic";

// One of the organisation's conversations with the public graph's Assistant,
// held from this deployment (docs/outward-acts.md, "Asking the public
// Assistant"). Read from minerval.ai under the organisation's account; a
// member who may not act on the public graph gets a 404.
export default async function PublicAskPage({ params }: { params: Promise<{ id: string }> }) {
  if (!membersOnly()) notFound();
  const { id } = await params;
  const session = await auth();
  if (!session?.externalId) redirect(`/signin?callbackUrl=${encodeURIComponent(`/ask/public/${id}`)}`);
  if (!accountApiConfigured()) notFound();

  let convo: PublicConvo;
  try {
    convo = (await fetchPublicAssistantConversation(session.externalId, id)).conversation as PublicConvo;
  } catch (err) {
    if (err instanceof AccountApiError && [400, 403, 404].includes(err.status)) notFound();
    throw err;
  }
  const connection = await fetchConnection(session.externalId).catch(() => null);

  return (
    <PublicAssistantConversation
      key={id}
      initial={convo}
      organisation={connection?.organization?.name ?? null}
      site={connection?.web_url ?? null}
    />
  );
}
