import type { Metadata } from "next";
import { notFound, redirect } from "next/navigation";
import { auth } from "@/auth";
import { HelpThread } from "@/components/support/HelpThread";
import { WorkHead, WorkPage, Pill, shortWhen } from "@/components/work/ui";
import { fetchHelpRequest } from "@/lib/support-api";

export const metadata: Metadata = { title: "Help · Minerval" };
export const dynamic = "force-dynamic";

// One of the person's requests for help: the thread with a supporter, a reply,
// and closing it (docs/support.md, "Asking for help").

export default async function HelpRequestPage({ params }: { params: Promise<{ id: string }> }) {
  const session = await auth();
  if (!session?.externalId) redirect("/signin");
  const { id } = await params;
  const request = await fetchHelpRequest(session.externalId, id);
  if (!request) notFound();
  return (
    <WorkPage>
      <WorkHead
        title={request.subject ?? "Your account"}
        crumbs={[
          { href: "/account", label: "Account" },
          { href: "/account/help", label: "Help" },
        ]}
        sub={
          <>
            Opened {shortWhen(request.opened_at)}
            {request.shares_content && " · a supporter may read the conversation while this is open"}
          </>
        }
        tags={<Pill tone={request.status === "open" ? "warn" : "neu"}>{request.status}</Pill>}
      />
      <HelpThread request={request} viewer="person" />
    </WorkPage>
  );
}
