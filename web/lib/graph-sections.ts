import type { WorkSection } from "./work-sections";

// The sidebar a signed-in person is shown on the public site, where private
// graphs are made (components/work/GraphShell.tsx; docs/private-graphs.md,
// "Your graph"). It is the workspace's sidebar (components/work/Sidebar.tsx)
// with the pages of a person's own graph in place of a deployment's: what
// waits on them, what leaves their graph, who reads it and what keeps it
// assessed, beside the public graph's own pages.
//
// A person with no private graph is shown their home and the public graph's
// pages. The pages of a graph are listed once they belong to one; each page
// still says what it needs when it is reached by its address.

//
// Each private graph is an entry of its own, under its owner's name, so that
// a person finds their organization's graph without knowing its label.

export function graphSections(mine: {
  belongsToAGraph: boolean;
  administersAGraph: boolean;
  /** The private graphs the person belongs to: what each is called, and the address it is read at. */
  graphs?: Array<{ name: string; href: string }>;
}): WorkSection[] {
  const sections: WorkSection[] = [
    {
      name: null,
      pages: [
        { href: "/home", name: "Your graph", icon: "inbox" },
        // What waits at the graph's gate on its administrators: the gate's own page, as in a deployment (lib/work-sections.ts).
        ...(mine.administersAGraph ? [{ href: "/gate", name: "Review", icon: "review" as const, signal: "review" as const }] : []),
      ],
    },
    {
      name: "Graph",
      pages: [
        { href: "/ask", name: "Ask", icon: "ask" },
        { href: "/graph", name: "Graph", icon: "claims", also: ["/claims", "/arguments", "/contributions", "/contributors", "/sources"] },
        { href: "/mandates", name: "Mandates", icon: "mandates" },
        { href: "/findings", name: "Findings", icon: "findings", also: ["/tags"] },
        { href: "/requests", name: "Requests", icon: "requests" },
        { href: "/docs", name: "Docs", icon: "docs" },
      ],
    },
  ];
  if (mine.graphs?.length) {
    sections.splice(1, 0, {
      name: mine.graphs.length > 1 ? "Private graphs" : "Private graph",
      pages: mine.graphs.map((g) => ({ href: g.href, name: g.name, icon: "labels" as const })),
    });
  }
  if (mine.belongsToAGraph) {
    // What leaves the graph: its gate to the public graph, and the policy the Redactor works under. Its administrators' page.
    if (mine.administersAGraph) sections.push({ name: "Sharing", pages: [{ href: "/gates", name: "Boundaries", icon: "boundaries" }] });
    sections.push(
      {
        // Named as a deployment's sidebar names them (lib/work-sections.ts), so a graph is found the same way in both.
        name: "Admin",
        pages: [
          { href: "/home/graph", name: "Labels and people", icon: "labels" },
          { href: "/home/upkeep", name: "Upkeep", icon: "budget" },
          { href: "/home/log", name: "Activity log", icon: "log" },
        ],
      }
    );
  }
  sections.push({
    name: "Public graph",
    pages: [
      { href: "/?front=1", name: "Front page", icon: "globe" },
      { href: "/published", name: "Published graphs", icon: "releases" },
      { href: "/about", name: "About", icon: "docs" },
    ],
  });
  return sections;
}
