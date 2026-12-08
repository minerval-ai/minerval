import type { Metadata } from "next";
import Link from "next/link";
import { notFound, redirect } from "next/navigation";
import { auth } from "@/auth";
import { HelpThread } from "@/components/support/HelpThread";
import { Banner, Card, Kv, Pill, WorkHead, WorkPage, shortWhen } from "@/components/work/ui";
import { AccountApiError } from "@/lib/account-api";
import { fetchHelpRequest, fetchSupportCeilings, readSharedConversation } from "@/lib/support-api";

export const metadata: Metadata = { title: "Request for help · Support · Minerval" };
export const dynamic = "force-dynamic";

// A request for help, as a supporter sees it: the thread, the item it is
// about on the account's page, and, where the person let a supporter read it,
// the conversation it is about. Reading that is a support act the person sees,
// so it happens only when the supporter asks for it (`?read=1`).

export default async function SupportRequestPage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams: Promise<{ read?: string }>;
}) {
  const session = await auth();
  if (!session?.externalId) redirect("/signin");
  const externalId = session.externalId;
  const [{ id }, { read }] = await Promise.all([params, searchParams]);
  if (!(await fetchSupportCeilings(externalId))) notFound();
  const request = await fetchHelpRequest(externalId, id);
  if (!request) notFound();

  let shared: Awaited<ReturnType<typeof readSharedConversation>> | null = null;
  let sharedError: string | null = null;
  if (read === "1" && request.shares_content && request.status === "open") {
    try {
      shared = await readSharedConversation(externalId, id);
    } catch (err) {
      sharedError = err instanceof AccountApiError ? err.message : "The conversation could not be read.";
    }
  }
  const accountHref = `/support/desk?account=${request.account_id}${request.subject_id ? `&request=${request.id}#item-${request.subject_id}` : ""}`;

  return (
    <WorkPage>
      <WorkHead
        title={request.subject ?? "Their account"}
        crumbs={[{ href: "/support/desk", label: "Support" }]}
        sub={
          <>
            {request.account_name} · opened {shortWhen(request.opened_at)}
          </>
        }
        tags={<Pill tone={request.status === "open" ? "warn" : "neu"}>{request.status}</Pill>}
        actions={<Link href={accountHref}>Open the account</Link>}
      />
      <Kv
        rows={[
          ["Account", <Link key="a" href={accountHref}>{request.account_name}</Link>],
          !!request.subject_kind && ["About", <span key="s">{request.subject} <span className="w-mono w-muted">{request.subject_id}</span></span>],
          ["Conversation", request.shares_content ? "the person let a supporter read it while this is open" : "not shared"],
        ]}
      />
      {request.handed_over_at && request.status === "open" && (
        <Banner tone="warn">
          Handed to a person on the team {shortWhen(request.handed_over_at)}: {request.handover_note}. Answering here takes it
          up.
        </Banner>
      )}
      {request.shares_content && request.status === "open" && !shared && (
        <Banner>
          The person let a supporter read the conversation this is about. Reading it is recorded as a support act that they
          see. <Link href={`/support/desk/requests/${id}?read=1`}>Read it</Link>
        </Banner>
      )}
      {sharedError && <Banner tone="bad">{sharedError}</Banner>}
      {shared && (
        <Card title={shared.title ?? "The shared conversation"}>
          <SharedMessages messages={shared.messages} />
        </Card>
      )}
      <HelpThread request={request} viewer="support" />
    </WorkPage>
  );
}

/** The conversation's turns, each with who spoke; anything not in that shape as it is stored. */
function SharedMessages({ messages }: { messages: unknown }) {
  if (!Array.isArray(messages)) return <pre style={{ whiteSpace: "pre-wrap", margin: 0 }}>{JSON.stringify(messages, null, 2)}</pre>;
  return (
    <div className="w-feed">
      {messages.map((m, i) => {
        const turn = (m ?? {}) as { role?: unknown; content?: unknown };
        const text = typeof turn.content === "string" ? turn.content : JSON.stringify(turn.content ?? m, null, 2);
        return (
          <div key={i} style={{ marginBottom: 10 }}>
            <div className="w-muted">{typeof turn.role === "string" ? turn.role : "turn"}</div>
            <div style={{ whiteSpace: "pre-wrap" }}>{text}</div>
          </div>
        );
      })}
    </div>
  );
}
