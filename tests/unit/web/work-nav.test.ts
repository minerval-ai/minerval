import { describe, expect, it } from "vitest";
import { pageOf, workSections } from "../../../web/lib/work-sections";

// The workspace's sidebar lists every page a member works in, in sections, from
// one list (web/lib/work-sections.ts), so every page sits in exactly one section
// and the page being read is marked from its address.
describe("the members' work pages", () => {
  const everything = { permissions: ["read", "direct", "consent", "administer"], clearance: ["public", "finance"] };
  const names = (m: { permissions: string[]; clearance: string[] }) =>
    workSections(m).map((s) => `${s.name ?? "-"}: ${s.pages.map((p) => p.name).join(", ")}`);

  it("puts every page in one section", () => {
    const hrefs = workSections(everything).flatMap((s) => s.pages.map((p) => p.href));
    expect(new Set(hrefs).size).toBe(hrefs.length);
  });

  it("finds the section of a page from its address, the longest listed page first", () => {
    const sections = workSections(everything);
    const sectionOf = (path: string) => sections.find((s) => s.pages.some((p) => p.href === pageOf(sections, path)))?.name;
    expect(sectionOf("/admin/outside/requests")).toBe("Public graph");
    expect(sectionOf("/admin/connections/abc")).toBe("Material");
    expect(sectionOf("/admin")).toBe("Admin");
    expect(sectionOf("/admin/owls")).toBe("Admin");
    expect(sectionOf("/releases/abc/pages/def")).toBe("Sharing");
    // The old address, which redirects there.
    expect(sectionOf("/showings/abc/pages/def")).toBe("Sharing");
    expect(sectionOf("/redaction-policies/abc")).toBe("Sharing");
    expect(sectionOf("/file-sets/abc")).toBe("Material");
    expect(sectionOf("/outbound")).toBe("Public graph");
    expect(sectionOf("/admin/outside/reports")).toBe("Public graph");
    expect(sectionOf("/claims/abc")).toBe("Graph");
    expect(sectionOf("/gatesx")).toBeUndefined();
  });

  it("marks the page a path is under, by the longest address", () => {
    const sections = workSections(everything);
    expect(pageOf(sections, "/admin/outside/said-back")).toBe("/admin/outside/said-back");
    expect(pageOf(sections, "/admin/outside")).toBe("/admin/outside");
    expect(pageOf(sections, "/admin/usage-report")).toBe("/admin/budget");
    expect(pageOf(sections, "/gate")).toBe("/gate");
    expect(pageOf(sections, "/gates/abc")).toBe("/gates");
  });

  it("shows a person the pages they can use", () => {
    // Every member has the inbox, the graph, the mirror of the public graph, and who holds what with the log of every administrative act.
    expect(names({ permissions: ["read"], clearance: ["public"] })).toEqual([
      "-: Inbox",
      "Graph: Ask, Graph, Mandates, Findings, Requests, Docs",
      "Public graph: Mirror",
      "Admin: People, Activity log",
    ]);
    // A reader at a label besides public sees the releases that reach it.
    expect(names({ permissions: ["read"], clearance: ["public", "finance"] })[2]).toBe("Sharing: Releases, Boundaries");
    // Someone who consents for a party reviews, and follows the public graph, since an agent's report goes out through the gate.
    expect(names({ permissions: ["consent"], clearance: ["public"] })).toEqual([
      "-: Inbox, Review",
      "Graph: Ask, Graph, Mandates, Findings, Requests, Docs",
      "Sharing: Releases, Boundaries",
      "Public graph: Overview, Mirror, Requests, Replies, Outbox",
      "Admin: People, Activity log",
    ]);
    // An administrator has the admin section and the organisation's connections.
    const admin = names({ permissions: ["administer"], clearance: ["public"] });
    expect(admin).toContain("Material: Sources, File sets, Connections");
    expect(admin).toContain("Admin: Health, People, Labels, Parties, Budget, Settings, Activity log");
  });
});

// The sidebar a signed-in person is shown on the public site where private
// graphs are made (web/lib/graph-sections.ts).
describe("the pages of a person's own graph on the public site", () => {
  it("lists a graph's own pages only to someone who belongs to one, each page once", async () => {
    const { graphSections } = await import("../../../web/lib/graph-sections");
    const hrefs = (belongs: boolean, administers = belongs) =>
      graphSections({ belongsToAGraph: belongs, administersAGraph: administers }).flatMap((s) => s.pages.map((p) => p.href));
    expect(hrefs(false)).toContain("/home");
    expect(hrefs(false).some((h) => h.startsWith("/home/") || h.startsWith("/gate"))).toBe(false);
    expect(hrefs(true)).toEqual(expect.arrayContaining(["/gate", "/gates", "/home/graph", "/home/upkeep", "/home/log"]));
    expect(new Set(hrefs(true)).size).toBe(hrefs(true).length);
    // The gate's pages are its administrators': someone who only reads a graph is not shown them.
    expect(hrefs(true, false)).toEqual(expect.arrayContaining(["/home/graph", "/home/upkeep", "/home/log"]));
    expect(hrefs(true, false).some((h) => h.startsWith("/gate"))).toBe(false);
  });

  it("lists each private graph under its owner's name, and marks it where the graph is read at its label", async () => {
    const { graphSections } = await import("../../../web/lib/graph-sections");
    const { graphReadAt, graphName } = await import("../../../web/lib/graph-names");
    const { graphHref } = await import("../../../web/lib/graph");
    const graphs = [
      { owner: { display_name: "Acme", kind: "organization" as const }, labels: [{ name: "g1-0", local_name: "base", is_base: true }, { name: "g1-ab", local_name: "finance", is_base: false }] },
      { owner: { display_name: "Dana", kind: "person" as const }, labels: [{ name: "g2-0", local_name: "base", is_base: true }] },
    ];
    const sections = graphSections({
      belongsToAGraph: true,
      administersAGraph: false,
      graphs: graphs.map((g) => ({ name: graphName(g), href: graphHref(g.labels[0]!.name) })),
    });
    expect(sections[1]).toMatchObject({ name: "Private graphs", pages: [{ name: "Acme", href: "/graph?at=g1-0" }, { name: "Only you", href: "/graph?at=g2-0" }] });
    expect(pageOf(sections, "/graph", "g1-0")).toBe("/graph?at=g1-0");
    // A label with no entry of its own, and the graph read at none.
    expect(pageOf(sections, "/graph", "g1-ab")).toBe("/graph");
    expect(pageOf(sections, "/graph")).toBe("/graph");
    expect(graphReadAt(graphs, "g1-ab")).toMatchObject({ title: "Acme’s private graph · finance", name: "Acme · finance" });
    expect(graphReadAt(graphs, "g2-0")?.title).toBe("Your private graph");
    expect(graphReadAt(graphs, "elsewhere")).toBeNull();
  });

  it("marks the page being read, a graph's page before the home it sits under", async () => {
    const { graphSections } = await import("../../../web/lib/graph-sections");
    const sections = graphSections({ belongsToAGraph: true, administersAGraph: true });
    expect(pageOf(sections, "/home")).toBe("/home");
    expect(pageOf(sections, "/home/graph")).toBe("/home/graph");
    expect(pageOf(sections, "/gates/abc")).toBe("/gates");
    expect(pageOf(sections, "/claims/abc")).toBe("/graph");
  });
});
