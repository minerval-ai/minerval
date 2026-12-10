// The whole-graph map (/graph, docs/graph-view.md): what the API's /graph
// routes answer, and the small facts every view of it shares.

export interface GraphLayout {
  version: number | null;
  nodes: {
    id: string[];
    x: number[];
    y: number[];
    kind: string[];
    /** A claim's status; `judged` for another kind with a judgment in force; null where nothing is judged yet. */
    status: Array<string | null>;
    importance: number[];
    work: boolean[];
  };
  unplaced: number;
}

export interface GraphEdges {
  parent: string[];
  child: string[];
  relation: string[];
}

export interface GraphTagArea {
  slug: string;
  name: string;
  count: number;
  area: { x: number; y: number; rx: number; ry: number } | null;
  edges_inside: number;
  edges_out: number;
  work: number;
}

export interface GraphTags {
  tags: GraphTagArea[];
  bundles: Array<{ a: string; b: string; edges: number }>;
}

export interface GraphTagNode {
  id: string;
  text: string;
  kind: string;
  status: string | null;
  importance: number;
  work: boolean;
  edges_out: number;
}

export interface GraphTagView {
  tag: { slug: string; name: string; description: string };
  requested_slug: string | null;
  count: number;
  nodes: GraphTagNode[];
  pieces: Array<Array<{ id: string; depth: number }>>;
  alone: string[];
  edges: Array<{ parent: string; child: string; relation: string }>;
  outside: Array<{
    id: string;
    text: string;
    kind: string;
    status: string | null;
    importance: number;
    tag: { slug: string; name: string } | null;
  }>;
  edges_inside: number;
  edges_out: number;
  shares_nodes_with: Array<{ slug: string; name: string; nodes: number }>;
  joined_to: Array<{ slug: string; name: string; edges: number }>;
}

/** The colour token of a node's status: a claim's verdict, or a neutral one for a judged node of another kind. */
export function statusToken(status: string | null): string {
  if (status === null) return "unassessed";
  if (status === "judged") return "unknown";
  return status;
}

/** How many nodes a tag view draws unless asked for more. */
export const TAG_LIMIT = 150;

export function graphTagHref(slug: string, extra: Record<string, string | number | undefined> = {}): string {
  const p = new URLSearchParams({ tag: slug });
  for (const [k, v] of Object.entries(extra)) if (v !== undefined) p.set(k, String(v));
  return `/graph?${p.toString()}`;
}
