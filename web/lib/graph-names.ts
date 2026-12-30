// What a private graph and its labels are called on the public site. A row
// carries its label's name, which says nothing by design (the graph's key
// and a number), so every page that shows one says whose graph it is.

interface Graph {
  owner: { display_name: string; kind: "person" | "organization" };
  labels: Array<{ name: string; local_name: string; is_base: boolean }>;
}

/** A graph by its owner, as an entry in a list: "Only you", "Acme". */
export function graphName(g: Pick<Graph, "owner">): string {
  return g.owner.kind === "organization" ? g.owner.display_name : "Only you";
}

/** A label by its graph and its own name there: "Acme", "Acme · finance". */
export function graphLabelName(g: Graph, label: { local_name: string; is_base: boolean }): string {
  return label.is_base ? graphName(g) : `${graphName(g)} · ${label.local_name}`;
}

/** What each label of the person's graphs is called, by the name rows carry. */
export function graphLabelNames(graphs: Graph[]): Record<string, string> {
  return Object.fromEntries(graphs.flatMap((g) => g.labels.map((l) => [l.name, graphLabelName(g, l)])));
}

/** The graph a page is read at a label of, and its heading, or null where the label is of none of them. */
export function graphReadAt<G extends Graph>(graphs: G[], at: string | null): { graph: G; title: string; name: string } | null {
  for (const graph of at ? graphs : []) {
    const label = graph.labels.find((l) => l.name === at);
    if (!label) continue;
    const whose = graph.owner.kind === "organization" ? `${graph.owner.display_name}’s private graph` : "Your private graph";
    return { graph, title: label.is_base ? whose : `${whose} · ${label.local_name}`, name: graphLabelName(graph, label) };
  }
  return null;
}
