import { Suspense, type ReactNode } from "react";
import { auth } from "../../auth";
import {
  accountApiConfigured,
  listGrantConversations,
  listGrants,
  listPages,
} from "../../lib/account-api";
import { loadAssistantHome } from "../../lib/assistant-home";
import { AskSidebar, type SidebarItem } from "./AskSidebar";
import { loadStanding } from "../../lib/standing";
import { fetchPublicAssistantConversations } from "../../lib/outside-api";

export const dynamic = "force-dynamic";

// The Ask section is laid out as a chat, not as an article: a sidebar of what
// the account already has, the conversation or page in the middle, and (in a
// conversation) a panel on the right for a cited node or a saved page. The
// shell fills the window under the masthead, so the composer is always in
// view. Signed out, there is nothing to list and the page stands alone.
//
// The sidebar takes four reads, and the conversation does not wait for them:
// it is sent first, and the sidebar's lists follow when they are read.
export default async function AskLayout({ children }: { children: ReactNode }) {
  const session = await auth();
  if (!session?.externalId || !accountApiConfigured()) return <>{children}</>;

  return (
    <div className="ask-shell">
      <Suspense fallback={<AskSidebar conversations={[]} pages={[]} mandates={[]} drafts={[]} reading />}>
        <AskSidebarLists externalId={session.externalId} />
      </Suspense>
      <div className="ask-main">{children}</div>
    </div>
  );
}

async function AskSidebarLists({ externalId }: { externalId: string }) {
  const [home, pages, grants, grantConversations, publicConversations] = await Promise.all([
    loadAssistantHome(externalId).catch(() => null),
    listPages(externalId).catch(() => []),
    listGrants(externalId).catch(() => []),
    listGrantConversations(externalId).catch(() => []),
    // The organisation's conversations with the public graph's Assistant, on a members-only
    // deployment connected to minerval.ai, for a person who may act there (docs/outward-acts.md).
    loadStanding().then(async (standing) => {
      if (standing.state !== "signed_in") return null;
      const list = await fetchPublicAssistantConversations(externalId).catch(() => null);
      if (!list?.connected) return null;
      return list.conversations.map(
        (c): SidebarItem => ({ id: c.id, title: c.title || "Untitled", ...(c.turn_state === "replying" ? { note: "working" } : {}) })
      );
    }),
  ]);
  // A conversation with a Grantmaker that has not been funded is a mandate
  // in draft, listed by its draft's title or, before there is a draft, by the
  // conversation's; once funded it is listed as the mandate.
  const drafts: SidebarItem[] = grantConversations
    .filter((c) => !c.grant_id && (c.status === "active" || c.status === "proposed"))
    .map((c) => ({
      id: c.id,
      title: c.title ?? "Untitled",
      note: c.turn.state === "replying" ? "working" : c.status === "proposed" ? "proposed" : "draft",
    }));
  const conversations: SidebarItem[] = (home?.conversations ?? []).map((c) => ({
    id: c.id,
    title: c.title,
    ...(c.turn_state === "replying" ? { note: "working" } : {}),
  }));

  return (
    <AskSidebar
      conversations={conversations}
      pages={pages.map((p) => ({ id: p.id, title: p.title }))}
      mandates={grants.map((g) => ({
        id: g.id,
        title: g.name,
        note:
          g.status === "pending_approval"
            ? "to approve"
            : g.status === "active" && g.budget_status === "paused_budget"
              ? "budget spent"
              : g.status.replace(/_/g, " "),
      }))}
      drafts={drafts}
      publicConversations={publicConversations}
    />
  );
}
