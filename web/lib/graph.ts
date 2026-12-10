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
    /** Read at a label: 'own' for its own nodes, 'judged' for a node below it judges, else null. */
    layer?: Array<"own" | "judged" | null>;
    /** Read at a label: for a node below it judges, the status standing beneath it. */
    below?: Array<string | null>;
  };
  unplaced: number;
  /** The label the map is read at, or null for everything the reader reads. */
  at?: string | null;
  /** The labels the map may be read at, with how many nodes each holds. */
  labels?: GraphLabel[];
}

export interface GraphLabel {
  name: string;
  nodes: number;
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
  /** Read at a label: how many of the tag's nodes are its own. */
  own?: number;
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
  layer?: "own" | "judged" | null;
  below?: string | null;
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
  at?: string | null;
  own?: number;
}

/** The colour token of a node's status: a claim's verdict, or a neutral one for a judged node of another kind. */
export function statusToken(status: string | null): string {
  if (status === null) return "unassessed";
  if (status === "judged") return "unknown";
  return status;
}

/** How many nodes a tag view draws unless asked for more. */
export const TAG_LIMIT = 150;

/** The whole graph, read at a label or at everything the reader reads. */
export function graphHref(at?: string | null): string {
  return at ? `/graph?${new URLSearchParams({ at }).toString()}` : "/graph";
}

export function graphTagHref(slug: string, extra: Record<string, string | number | null | undefined> = {}): string {
  const p = new URLSearchParams({ tag: slug });
  for (const [k, v] of Object.entries(extra)) if (v !== undefined && v !== null) p.set(k, String(v));
  return `/graph?${p.toString()}`;
}
