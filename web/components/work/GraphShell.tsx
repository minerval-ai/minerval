import Link from "next/link";
import type { ReactNode } from "react";
import { VersionLine } from "../VersionLine";
import { ThemeToggle } from "../ThemeToggle";
import { ActingAsProvider, ActingChip } from "../account/ActingAs";
import { accountApiConfigured } from "../../lib/account-api";
import { graphSections } from "../../lib/graph-sections";
import { graphHref } from "../../lib/graph";
import { graphName } from "../../lib/graph-names";
import { listMyGraphs } from "../../lib/your-graph";
import { initialsOf } from "./Shell";
import { Sidebar } from "./Sidebar";

// The frame of every page a signed-in person sees on the public site, where
// private graphs are made (lib/members.ts, privateGraphsOffered): the
// workspace's sidebar, with their own graph's pages and the public graph's,
// beside the page. It takes the place of the masthead and footer a visitor
// who is not signed in is shown (app/layout.tsx).
//
// It is the frame a member of a private deployment works in
// (components/work/Shell.tsx), so that a graph kept beside the public graph
// and one run as its own deployment are used the same way. A page keeps the
// reading column it has; nothing about a page changes with the frame.

export async function GraphShell({ externalId, name, children }: { externalId: string; name: string | null; children: ReactNode }) {
  const graphs = accountApiConfigured() ? await listMyGraphs(externalId).catch(() => []) : [];
  const sections = graphSections({
    belongsToAGraph: graphs.length > 0,
    administersAGraph: graphs.some((g) => g.you_administer),
    graphs: graphs.map((g) => ({ name: graphName(g), href: graphHref(g.base_label) })),
  }).map((s) => ({
    name: s.name,
    pages: s.pages.map(({ href, name: page, icon, also, signal }) => ({ href, name: page, icon, also, signal })),
  }));
  const person = name?.trim() || "You";
  const own = graphs.find((g) => g.owner.kind === "person" && g.you_administer);
  const organizations = graphs.filter((g) => g.owner.kind === "organization");
  const role = own
    ? organizations.length > 0
      ? `Your graph, and ${organizations.length === 1 ? organizations[0]!.owner.display_name : `${organizations.length} organizations`}`
      : "Your graph · only you"
    : organizations.length > 0
      ? organizations.map((g) => g.owner.display_name).join(", ")
      : "Your account";
  return (
    <ActingAsProvider>
      <div className="w-shell">
        <Sidebar
          sections={sections}
          person={person}
          role={role}
          initials={initialsOf(person)}
          home="/home"
          countsHref="/api/graph/counts"
          notice={<ActingChip />}
          tools={<ThemeToggle />}
        />
        <main className="w-main">
          <div className="frame">{children}</div>
          <div className="w-muted w-small" style={{ padding: "18px 28px 22px", display: "flex", gap: "1rem", flexWrap: "wrap" }}>
            <Link href="/terms">terms</Link>
            <Link href="/privacy">privacy</Link>
            <a href="https://github.com/minerval-ai/minerval">source</a>
            <VersionLine />
          </div>
        </main>
      </div>
    </ActingAsProvider>
  );
}
